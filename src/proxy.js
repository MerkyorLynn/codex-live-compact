import http from 'node:http'
import https from 'node:https'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { once } from 'node:events'
import { session, state } from './shadow.js'
import { fieldSpan, members } from './json-spans.js'
import { project, disconnect, invalidateStaleAuthorization } from './projection.js'
import { hookSettings, normalizeCost, usageCounts, recordUsage } from './telemetry.js'
import { policy } from './session-policy.js'
import { isLocalEndpointUrl, isLocalProviderId, isLocalRuntimeHost } from './penro-rates.js'

export const loopback = '127.0.0.1'
const limit = 32*1024**2
const oauth = 'Closed ChatGPT OAuth routes are unsupported. Use Layer 1 native Hook + MCP mode.'
export function upstreamURL(value='https://api.openai.com/v1') {
  const url = new URL(value)
  const host = url.hostname.toLowerCase().replace(/\.+$/,'')
  if (/(^|\.)chatgpt\.com$/.test(host) || host==='chat.openai.com') throw Error(oauth)
  const localHttp = url.protocol==='http:' && (host===loopback || isLocalRuntimeHost(url.hostname))
  if (url.username || url.password || url.search || url.hash || (url.protocol!=='https:' && !localHttp))
    throw Error('Use a fixed HTTPS API base URL without credentials, query or fragment. HTTP requires loopback or a supported local runtime name.')
  url.pathname = url.pathname.replace(/\/+$/,'')+'/'
  return url
}
function identity(headers,body) {
  let meta
  try { meta = JSON.parse(headers['x-codex-turn-metadata']) } catch {}
  const keys = [headers['x-live-compact-session'],headers['session_id'],headers['x-codex-session-id'],
    headers['x-session-id'],headers['thread-id'],meta?.thread_id,body.metadata?.session_id,body.metadata?.thread_id].filter(v=>v!=null)
  if (new Set(keys).size>1) throw Error('Conflicting session identifiers')
  const key = keys[0] ?? headers['session-id'] ?? headers.conversation_id ?? headers['x-conversation-id']
  if (!key) throw Error('Send session_id or X-Live-Compact-Session with the MCP thread ID')
  return session(key)
}

// A bounded observer alongside the original byte stream. Never delay SSE for a full response.
export function usageObserver(sse) {
  const decoder = new StringDecoder('utf8')
  let pending = '', data = [], length = 0, oversized = false, sample, counts
  let first = true, afterCR = false
  let localProvider, localEndpoint, eventName, terminal = false
  function parse(text) {
    if (text==='[DONE]') { terminal = true; return }
    try {
      const event = JSON.parse(text)
      const payload = event.response ?? event
      const type = event.type ?? eventName
      const failed = type==='response.failed' || type==='response.cancelled' || type==='response.canceled'
      const responseEnd = type==='response.completed' || type==='response.done' || type==='response.incomplete' || failed
      const chat = !type || type==='message' || type==='chat.completion.chunk'
      if (!responseEnd && !chat && type!=='response.created' && type!=='response.in_progress') return
      // Chat can send the final usage separately, after finish_reason with choices: [].
      const finished = chat && Array.isArray(event.choices) && event.choices.some(c=>c?.finish_reason!=null)
      const raw = responseEnd || (chat && (!sse || finished || !event.choices?.length))
        ? payload.usage ?? event.usage : undefined
      // Combine cumulative frames before a transport write can expose the sample.
      const next = raw && usageCounts(raw)
      if (next && counts) {
        for (const key of ['input_tokens','output_tokens']) next[key] ||= counts[key]
        for (const key of ['cached_input_tokens','reasoning_output_tokens']) next[key] = Math.max(counts[key],next[key])
      }
      if (next) counts = next
      const usage = next?.input_tokens ? next : undefined
      const cost = normalizeCost(payload.cost ?? event.cost)
      if (failed && !usage && !cost) return
      if (responseEnd || finished || usage) terminal = true
      const {model,window,autoCompactLimit} = hookSettings(payload)
      const requestId = payload.request_id ?? payload.requestId ?? event.request_id ?? event.requestId
      const responseId = payload.response_id ?? payload.responseId ?? payload.id ?? event.response_id ?? event.responseId
      const provider = payload.model_provider ?? payload.provider
      const baseUrl = payload.openai_base_url ?? payload.base_url
      // Retain a billing hint only. A reported endpoint cannot change the transport.
      if (typeof provider==='string' && provider.length<=256 && provider.trim()) localProvider = isLocalProviderId(provider)
      if (typeof baseUrl==='string' && URL.canParse(baseUrl)) localEndpoint = isLocalEndpointUrl(baseUrl)
      const localRoute = localProvider===undefined && localEndpoint===undefined ? undefined : !!(localProvider || localEndpoint)
      // Settings, pricing and usage may arrive independently and in either order.
      if (!usage && !cost && !model && !window && !autoCompactLimit && localRoute===undefined &&
          requestId==null && responseId==null) return
      sample = {usage:usage ?? sample?.usage,cost:cost ?? sample?.cost,model:model ?? sample?.model,
        window:window ?? sample?.window,autoCompactLimit:autoCompactLimit ?? sample?.autoCompactLimit,
        localRoute,requestId:requestId ?? sample?.requestId,responseId:responseId ?? sample?.responseId}
    } catch { /* keep forwarding non-JSON events */ }
  }
  function line(value) {
    if (!value) {
      if (!oversized && data.length) parse(data.join('\n'))
      data = []
      eventName = undefined
      oversized = false
      length = 0
    } else if (value.startsWith('event:')) {
      eventName = value.slice(6).trim()
    } else if (value.startsWith('data:')) {
      length+=value.length
      if (length>limit) oversized = true
      if (!oversized) data.push(value.slice(5).trimStart())
    }
  }
  function feed(text) {
    if (sse && text) {
      if (first && text.startsWith('\uFEFF')) text = text.slice(1)
      first = false
      // Dispatch CR immediately, then consume a split CRLF's LF exactly once.
      if (afterCR && text.startsWith('\n')) text = text.slice(1)
      afterCR = text.endsWith('\r')
      const lines = (pending+text).split(/\r\n|[\r\n]/)
      pending = lines.pop()
      for (const value of lines) line(value)
    } else pending+=text
    if (pending.length>limit) { pending=''; oversized=true }
  }
  return {
    push(bytes) {
      feed(decoder.write(bytes))
      if (terminal) return sample
    },
    finish() {
      feed(decoder.end())
      if (sse) { line(pending); line('') }
      else if (!oversized) parse(pending)
      return sample
    }
  }
}
function reject(res,status,message) {
  if (res.headersSent) return res.destroy()
  res.writeHead(status,{'content-type':'application/json'})
  res.end(JSON.stringify({error:{message}}))
}

// Locate each original item once, even if a replay reorders or removes
// groups. The archive and the outgoing splice must use the same value span.
function indexWire(source,field,items) {
  const array = fieldSpan(source,field)
  const spans = [...members(source,array.start)]
  const positions = new Map(items.map((item,i)=>[item,i]))
  function outputSpan(item,key) {
    const span = spans[positions.get(item)]
    return span.output ??= fieldSpan(source,key,span.start)
  }
  return {array,spans,positions,outputSpan}
}

// Reuse raw wire items by object identity. Even inside an edited item only
// its output value changes. No number, duplicate key or escape elsewhere
// in the request has to round-trip through the JavaScript object model.
function spliceProjection(source,{array,spans,positions,outputSpan},projected,changes) {
  let cursor = array.start+1, previous = -1
  const parts = [source.slice(0,cursor)]
  for (const [index,item] of projected.entries()) {
    const change = changes.get(item)
    const i = positions.get(change?.original ?? item)
    const span = spans[i]
    if (span && i===previous+1) parts.push(source.slice(cursor,span.start))
    else if (index) parts.push(',')
    if (!span) parts.push(JSON.stringify(item))
    else if (!change) parts.push(source.slice(span.start,span.end))
    else {
      const value = outputSpan(change.original,change.field)
      parts.push(source.slice(span.start,value.start),JSON.stringify(item[change.field]),source.slice(value.end,span.end))
    }
    previous = i
    if (span) cursor = span.end
  }
  parts.push(source.slice(previous===spans.length-1 ? cursor : array.end-1))
  return parts.join('')
}

export function createProxy({home,upstream,guard=process.env.CODEX_LIVE_COMPACT_APPEND_ONLY_GUARD || 'auto'}) {
  const base = upstreamURL(upstream)
  const localUpstream = isLocalEndpointUrl(base.href)
  if (!['auto','on','off'].includes(guard)) throw Error('Guard must be auto, on or off')
  const instance = randomUUID(), sessions = new Set()
  const server = http.createServer(async (req,res)=>{
    const route = /^\/(?:v1\/)?(responses|chat\/completions)$/.exec(req.url)
    if (req.method!=='POST' || !route) return reject(res,404,'Unsupported API route')
    const h = req.headers
    if (h.origin || h.cookie || h['openai-account-id'] || h['chatgpt-account-id'] || h.host!==loopback+':'+server.address()?.port)
      return reject(res,403,oauth)
    if (h['content-encoding'] && h['content-encoding']!=='identity') return reject(res,415,'Send plain JSON')
    const request = randomUUID()
    let id, encoded, requestCost, requestId
    try {
      const chunks = []
      let length = 0
      for await (const chunk of req) {
        length+=chunk.length
        if (length>limit) return reject(res,413,'Request too large')
        chunks.push(chunk)
      }
      const original = Buffer.concat(chunks)
      const source = new TextDecoder('utf-8',{fatal:true}).decode(original)
      const body = JSON.parse(source)
      const field = route[1]==='responses' ? 'input' : 'messages'
      if (body.previous_response_id || body.conversation || !Array.isArray(body[field]))
        return reject(res,400,'Use stateless input[] or messages[] without server-side conversation state')
      id = identity(h,body)
      requestCost = normalizeCost(body.cost)
      requestId = body.request_id ?? body.requestId ?? body.request?.id
      const changes = new WeakMap()
      let index
      const wire = ()=>index ??= indexWire(source,field,body[field])
      const rawOutput = (item,key)=>{
        const {start,end} = wire().outputSpan(item,key)
        return source.slice(start,end)
      }
      const projected = project(home,id,field,body[field],{instance,request,guard,changes,rawOutput,localUpstream,
        model:body.model,window:body.model_context_window,autoCompactLimit:body.model_auto_compact_token_limit,cost:requestCost})
      sessions.add(id)
      encoded = projected===body[field] ? original : Buffer.from(spliceProjection(source,wire(),projected,changes))
    } catch (e) {
      return reject(res,400,e.code || e instanceof SyntaxError || e instanceof TypeError ? 'Invalid request or unavailable vault' : e.message)
    }
    // Fixed route and origin. Do not forward cookies, host, routing headers or redirects.
    const headers = {'content-type':'application/json','content-length':encoded.length,'accept-encoding':'identity'}
    for (const name of ['authorization','api-key','x-api-key','openai-organization','openai-project','accept'])
      if (h[name]) headers[name] = h[name]
    const transport = base.protocol==='https:' ? https : http
    if (req.destroyed && res.destroyed) return
    const outgoing = transport.request(new URL(route[1],base),{method:'POST',headers},async upstreamResponse=>{
      const status = upstreamResponse.statusCode
      if (status>=300 && status<400) {
        upstreamResponse.resume()
        return reject(res,502,'API redirects are disabled')
      }
      const type = upstreamResponse.headers['content-type'] || 'application/json'
      const observer = usageObserver(/^\s*text\/event-stream\s*(?:;|$)/i.test(type))
      const responseHeaders = {'content-type':type,'cache-control':'no-store'}
      for (const name of ['content-encoding','x-request-id','retry-after'])
        if (upstreamResponse.headers[name]) responseHeaders[name] = upstreamResponse.headers[name]
      if (res.destroyed) return upstreamResponse.destroy()
      res.writeHead(status,responseHeaders)
      let applied
      function flush(sample) {
        if (status>=300 || !sample || sample===applied) return
        // A later frame can add a price or limit, but this request has only one usage sample.
        const usage = applied?.usage===sample.usage ? undefined : sample.usage
        requestId ??= sample.requestId ?? upstreamResponse.headers['x-request-id']
        // Anonymous usage frames from this transport share one request.
        if (usage && sample.responseId==null) requestId ??= request
        const ids = {requestId,responseId:sample.responseId}
        state(home,id,s=>{
          if (s.disabled || s.proxy?.instance!==instance || s.proxy.request!==request) return
          const cost = s.proxy.zeroRequestCost ?? sample.cost ?? requestCost
          if (!recordUsage(s,usage,sample.model,sample.window,sample.autoCompactLimit,cost,s.proxy.requestedModel,ids)) return
          if (sample.localRoute!==undefined) s.reportedLocal = sample.localRoute
          if (usage) {
            s.latestWireTokens = s.proxy.wireTokens + (s.proxy.noticeTokens || 0)
            s.latestWireHistory = s.proxy.history
          }
          invalidateStaleAuthorization(s)
          if (!s.frozen && (sample.cost || sample.window || sample.autoCompactLimit ||
              sample.localRoute!==undefined || s.policy?.cfg?.model!==s.model)) policy(s)
        })
        applied = sample
      }
      try {
        for await (const chunk of upstreamResponse) {
          // The client can redeem a grant or close the connection on this very write.
          flush(observer.push(chunk))
          if (!res.write(chunk)) await once(res,'drain',{signal:AbortSignal.timeout(30000)})
        }
        flush(observer.finish())
        res.end()
      } catch { res.destroy() }
    })
    outgoing.on('error',()=>reject(res,502,'API upstream unavailable'))
    outgoing.setTimeout(300000,()=>outgoing.destroy())
    res.on('close',()=>{ if (!res.writableFinished) outgoing.destroy() })
    outgoing.end(encoded)
  })
  server.once('close',()=>{
    for (const id of sessions) {
      try { disconnect(home,id,instance) } catch { /* A dead process also invalidates the binding. */ }
    }
  })
  return server
}
export async function startProxy({port=0,...options}) {
  if (!/^\d+$/.test(String(port)) || Number(port)>65535) throw Error('Invalid port')
  const server = createProxy(options)
  server.listen(Number(port),loopback)
  await once(server,'listening')
  return server
}

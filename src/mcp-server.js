import { createInterface } from 'node:readline'
import { version, sanitizedError, observe } from './diagnostics.js'
import { context, ToolArgumentError } from './context.js'

const editFields = {
  start_id:{type:'string',description:'First inclusive group ID from map. A..B maps to {start_id: "A", end_id: "B"}. Use the shorthand only when end_id is omitted.'},
  end_id:{type:'string',description:'Last inclusive group ID from map. For A..B use start_id "A" and end_id "B". Omit for a single group.'},
  text:{type:['string','null']},
  correction:{type:'boolean'},override:{type:'boolean'}
}
const tool = {
  name:'live_compact_context',
  description:'Recall session Shadow. read target ingress:<id>#L10-L12, fold:index, fold:<id> or compact:<id> (index=true for map). find query literal or /regex/i with optional target prefix. Zero-based offset and UTF-16 column. Follow nextLine and nextColumn for sequential pages. A long-line hit includes matchColumn and a separate text window. checkpoint saves a structured summary or loads target. map lists current groups. Only in projection mode, replace or fold disjoint changes [{start_id,end_id,text}] with inclusive group IDs. Use null for deletion. Preserve constraints. preset selects economics. freeze pauses new work. disable bypasses hooks and projections for this session until enable. stats, read and find remain available.',
  inputSchema:{ type:'object', required:['action'], additionalProperties:false, properties:{
    action:{ type:'string', enum:['read','find','fold','checkpoint','stats','replace','map','preset','freeze','disable','enable'] },
    preset:{type:'string',enum:['latest','vnext','paper-v1','experimental']},freeze:{type:'boolean'},
    ...editFields,
    source:{type:'string',enum:['manual','policy'],description:'Defaults to policy and requires a current notice. Use manual explicitly to select other editable groups from map. Locked groups stay protected.'},
    changes:{type:'array',minItems:1,maxItems:64,items:{
      type:'object',properties:editFields,additionalProperties:false,required:['start_id','text']
    }},
    ...Object.fromEntries(['target','query','summary'].map(k=>[k,{type:'string'}])),
    ...Object.fromEntries(['constraints','decisions','failures','next','files','evidence'].map(k=>[k,{type:'array',items:{type:'string'}}])),
    offset:{type:'integer',minimum:0},column:{type:'integer',minimum:0},
    limit:{type:'integer',minimum:1,maximum:400,description:'Defaults to 120 lines for read (24,000 characters) or 20 matches for find.'},
    regex:{type:'boolean'},index:{type:'boolean'}
  }}
}
function dispatch(method,params) {
  switch(method) {
    case 'initialize': return {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'live_compact',version}}
    case 'server/discover':
    case 'ping': return {}
    // Full app-server inventory also probes resources on tools-only servers.
    case 'resources/list': return {resources:[]}
    case 'resources/templates/list': return {resourceTemplates:[]}
    case 'tools/list': return {tools:[tool]}
    case 'tools/call': {
      const meta = params?._meta
      const id = meta?.threadId || meta?.['x-codex-turn-metadata']?.thread_id
      try {
        if (params.name !== tool.name) throw Error('Unknown tool')
        const result = context(process.argv[2],id,params.arguments)
        return {content:[{type:'text',text:JSON.stringify(result)}]}
      } catch(e) {
        const error = sanitizedError(e,'mcp')
        if (!['stats','map'].includes(params?.arguments?.action)) observe(process.argv[2],id,{error})
        if (e instanceof ToolArgumentError || e?.appliedToHistory===false) {
          const structuredContent = e instanceof ToolArgumentError
            ? {appliedToHistory:false,code:error.code,error:e.message}
            : {appliedToHistory:false,error:'Policy boundary'}
          return {isError:true,structuredContent,content:[{type:'text',text:JSON.stringify(structuredContent)}]}
        }
        const text = error.category+' / '+error.code
        return {isError:true,content:[{type:'text',text}]}
      }
    }
    default: throw Error('Method not found')
  }
}
for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
  let req
  try {
    req = JSON.parse(line)
    if (req.id == null) continue
    console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result:dispatch(req.method,req.params)}))
  } catch {
    console.log(JSON.stringify({jsonrpc:'2.0',id:req?.id ?? null,error:req ?
      {code:-32601,message:'Method not found'} : {code:-32700,message:'Parse error'}}))
  }
}

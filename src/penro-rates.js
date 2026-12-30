// Penro Loop v1.2.1, Xiangjin Xie (muzhi-xie/penro-loop). Apache-2.0.
// Adapted for Codex Live Compact. See NOTICE and LICENSE-PENRO.
import { BlockList, isIP } from 'node:net';

export const LOCAL_COMPUTE_RATES = Object.freeze([10, 1, 25]);
export const UNLISTED_CLOUD_RATES = Object.freeze([1, 0.05, 5]);

// USD per million tokens: input, cached input, output. Use standard short
// context rates and the existing off-peak baseline for DeepSeek.
const MODEL_CATALOG = {
    'gpt-6.3-astra': {rates: [8, 0.4, 40]},
    'gpt-6.2-sol': {rates: [2, 0.1, 10]},
    'gpt-6.1-terra': {rates: [1, 0.05, 5]},
    'gpt-6-luna': {rates: [0.1, 0.01, 0.5]},
    'gemini-4-carbon': {rates: [4, 0.2, 20]},
    'gemini-4-neon': {rates: [3, 0.15, 15]},
    'gemini-4-hydrogen': {rates: [1.5, 0.075, 7.5]},
    'gemini-helium': {rates: [1.5, 0.075, 7.5]},
    'hy4': {rates: [0.417, 0.021, 1.2505]},
    'hy4-preview': {rates: [0.834, 0.042, 2.501]},
    'glm-5': {rates: [1, 0.2, 3.2]},
    'glm-5.3': {rates: [1.4, 0.26, 4.4]},
    'glm-5.3-flash': {rates: [0.15, 0.03, 0.5]},
    'glm-5.3-flashx': {rates: [0.37, 0.075, 1.25]},
    'gpt-5.4': {
        rates: [
            2.5,
            0.25,
            15
        ]
    },
    'claude-opus-4-6': {
        rates: [
            5,
            0.5,
            25
        ]
    },
    'claude-opus-4-7': {
        rates: [
            5,
            0.5,
            25
        ]
    },
    'gpt-5.4-mini': {
        rates: [
            0.75,
            0.075,
            4.5
        ]
    },
    'gpt-4.1-mini': {
        rates: [
            0.4,
            0.1,
            1.6
        ]
    },
    'gpt-4o': {
        rates: [
            2.5,
            1.25,
            10
        ]
    },
    'claude-sonnet-4-5': {
        rates: [
            3,
            0.3,
            15
        ]
    },
    'claude-sonnet-4-6': {
        rates: [
            3,
            0.3,
            15
        ]
    },
    'gemini-2.5-flash-lite': {
        rates: [
            0.1,
            0.01,
            0.4
        ]
    },
    'gemini-2.5-flash': {
        rates: [
            0.3,
            0.03,
            2.5
        ]
    },
    'gemini-2.5-pro': {
        rates: [
            1.25,
            0.125,
            10
        ],
        pricingCliffTokens: 200000
    },
    'deepseek-flash': {
        rates: [
            0.15,
            0.003,
            0.6
        ],
        defaultLambda: 2
    },
    'deepseek-v4-flash': {
        rates: [
            0.15,
            0.003,
            0.6
        ],
        defaultLambda: 2
    },
    'deepseek-v4.1-flash': {
        rates: [
            0.15,
            0.003,
            0.6
        ],
        defaultLambda: 2
    },
    'deepseek-v4-pro': {
        rates: [
            0.66,
            0.022,
            1.98
        ]
    }
};
const SNAPSHOT_SUFFIX = /-(?:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:preview|exp)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;
export function normalizeModelId(model) {
    const bare = (model?.toLowerCase().split('/').at(-1) ?? '').replace(/\[[0-9]+[km]\]$/, '');
    if (!bare || Object.hasOwn(MODEL_CATALOG, bare)) return bare;
    return bare.replace(SNAPSHOT_SUFFIX, '');
}
export function resolveDefaultLambda(model) {
    const key = normalizeModelId(model);
    if (Object.hasOwn(MODEL_CATALOG, key) && MODEL_CATALOG[key].defaultLambda !== undefined) {
        return MODEL_CATALOG[key].defaultLambda;
    }
    return key.includes('deepseek') && key.includes('flash') ? 2 : 1;
}
// Family estimates are for decisions only. Exact cards and host rates take precedence.
function family(key) {
    const card = id => [...MODEL_CATALOG[id].rates];
    if (/^gpt-6(?:[.-]|$)/.test(key)) {
        if (key.includes('astra') || /^gpt-6\.3$/.test(key)) return card('gpt-6.3-astra');
        if (key.includes('terra')) return card('gpt-6.1-terra');
        if (key.includes('luna')) return card('gpt-6-luna');
        return card('gpt-6.2-sol');
    }
    if (/^gemini-(?:4|helium|pro-orchestrator-neon)(?:[.-]|$)/.test(key)) {
        if (key.includes('carbon')) return card('gemini-4-carbon');
        if (key.includes('helium') || key.includes('hydrogen') || key.includes('flash')) return card('gemini-helium');
        return card('gemini-4-neon');
    }
    if (/^glm-5(?:[.-]|$)/.test(key)) {
        if (key.includes('flashx')) return card('glm-5.3-flashx');
        if (key.includes('flash')) return card('glm-5.3-flash');
        return card('glm-5.3');
    }
    if (/^gpt-5/.test(key)) return [2.5, 0.25, 15];
    if (/^o3/.test(key)) return [2, 0.5, 8];
    if (/^o4/.test(key)) return [1.1, 0.275, 4.4];
    if (key.startsWith('claude-')) {
        if (key.includes('opus')) return [5, 0.5, 25];
        return key.includes('haiku') ? [1, 0.1, 5] : [3, 0.3, 15];
    }
    if (key.startsWith('deepseek-')) return card(key.includes('flash') ? 'deepseek-v4-flash' : 'deepseek-v4-pro');
    if (/^(?:tencent-)?hy4\b/.test(key)) return card(key.endsWith('hy4') ? 'hy4' : 'hy4-preview');
}
function catalogRates(model) {
    const key = normalizeModelId(model);
    return Object.hasOwn(MODEL_CATALOG, key) ? MODEL_CATALOG[key].rates : family(key);
}
export function isZeroCostCard(cost) {
    return cost?.input === 0 && cost.output === 0 && (cost.cacheRead ?? 0) === 0 && (cost.cacheWrite ?? 0) === 0;
}
const localProviders = new Set([
    'ollama', 'lmstudio', 'lm-studio', 'vllm', 'llama.cpp', 'llamacpp', 'llama-server', 'mlx', 'sglang',
    'localai', 'jan', 'koboldcpp', 'exo', 'tabby', 'strata', 'local'
]);
export function isLocalProviderId(provider) {
    return localProviders.has(String(provider ?? '').trim().toLowerCase());
}
// Match the entire service name so a public domain containing a runtime name stays metered.
export function isLocalRuntimeHost(host) {
    return /^(?:ollama|vllm|lmstudio|llamacpp|llama-server|sglang|mlx|localai)(?:\.(?:local|internal|lan))?\.?$/i.test(host);
}
// Numeric network prefixes only. Never resolve a user-supplied host through DNS.
const localAddresses = new BlockList();
for (const [bits, a, b = 0] of [
    [8, 127], [8, 10], [12, 172, 16], [16, 192, 168], [10, 100, 64], [16, 169, 254], [32, 0]
]) localAddresses.addSubnet([a, b, 0, 0].join('.'), bits);
for (const [prefix, bits] of [['', 127], ['fc00', 7], ['fe80', 10]]) {
    localAddresses.addSubnet(prefix + '::', bits, 'ipv6');
}
export function isLocalEndpointUrl(baseUrl) {
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) return false;
    const raw = baseUrl.trim();
    if (/^(?:unix|socket):/i.test(raw)) return true;
    let url;
    try { url = new URL(raw.includes('://') ? raw : 'http://' + raw); }
    catch { return false; }
    const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    if ((url.protocol === 'http:' || url.protocol === 'https:') && isLocalRuntimeHost(url.hostname)) return true;
    if (/(?:^|\.)local(?:host)?$/.test(host)) return true;
    const version = isIP(host);
    return version !== 0 && localAddresses.check(host, version === 6 ? 'ipv6' : 'ipv4');
}
export function resolveBillingRegime({provider, model, baseUrl, cost, explicitRates, billingMode = 'auto'}) {
    if (billingMode === 'local' || billingMode === 'flat') return billingMode;
    if (billingMode !== 'metered' &&
        (isZeroCostCard(cost) || isLocalProviderId(provider) || isLocalEndpointUrl(baseUrl))) return 'local';
    return explicitRates || catalogRates(model) ? 'known_cloud' : 'unlisted_cloud';
}
export function resolvePricingCliff(model) {
    const key = normalizeModelId(model);
    if (/^gpt-(?:6(?:[.-]|$)|5)/.test(key)) return 272000;
    if (key.startsWith('claude-')) return 200000;
    return MODEL_CATALOG[key]?.pricingCliffTokens;
}
export function resolveCacheWriteMultiplier(model, cost) {
    const ratio = cost?.cacheWrite / cost?.input;
    if (Number.isFinite(ratio) && ratio > 0) return ratio;
    return normalizeModelId(model).startsWith('claude-') ? 1.25 : 1;
}
export function resolvePriceRates(model, explicit, cost, regime = resolveBillingRegime({model, cost, explicitRates: explicit})) {
    if (regime === 'local' || regime === 'flat') return LOCAL_COMPUTE_RATES;
    const valid = (p)=>Array.isArray(p) && p.length === 3 && p.every((n)=>Number.isFinite(n) && n >= 0) && p[1] > 0 && p[0] >= p[1];
    if (explicit) {
        if (!valid(explicit)) throw Error('Invalid priceRates');
        return [...explicit];
    }
    const card = catalogRates(model);
    if (Number.isFinite(cost?.input) && cost.input > 0) {
        const ratio = card ? card[1] / card[0] : 0.05;
        const host = [cost.input, cost.cacheRead === 0 ? ratio * cost.input : cost.cacheRead, cost.output];
        if (valid(host)) return host;
    }
    return card ? [...card] : UNLISTED_CLOUD_RATES;
}

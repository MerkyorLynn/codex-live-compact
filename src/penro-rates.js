// Penro Loop v1.2.0, Xiangjin Xie (muzhi-xie/penro-loop). Apache-2.0.
// Adapted for Codex Live Compact. See NOTICE and LICENSE-PENRO.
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
    return [10, 1, 50];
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
export function resolvePriceRates(model, explicit, cost) {
    const valid = (p)=>p.length === 3 && p.every((n)=>Number.isFinite(n) && n >= 0) && p[1] > 0 && p[0] >= p[1];
    if (explicit) {
        if (!valid(explicit)) throw Error('Invalid priceRates');
        return [
            ...explicit
        ];
    }
    if (cost) {
        const host = [
            cost.input,
            cost.cacheRead,
            cost.output
        ];
        if (valid(host)) return host;
    }
    const key = normalizeModelId(model);
    return Object.hasOwn(MODEL_CATALOG, key) ? [...MODEL_CATALOG[key].rates] : family(key);
}

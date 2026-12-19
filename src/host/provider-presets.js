// Provider display names kept for src/host/models.js (dead preset definitions,
// key URLs, and directory metadata removed in Batch 1).

const PROVIDER_DISPLAY_NAMES = Object.freeze({
  'openai-chatgpt': 'ChatGPT Plan',
  'xai-plan': 'SpaceXSI Plan',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  deepseek: 'DeepSeek API',
  'deepseek-official': 'DeepSeek',
  xai: 'SpaceXSI',
  openrouter: 'OpenRouter',
  opencode: 'OpenCode Zen',
  'opencode-go': 'OpenCode Go',
  modelgo: 'ModelGo',
  stepfun: 'StepFun',
  'stepfun-cn': 'StepFun CN',
  'stepfun-plan': 'StepFun Step Plan',
  'stepfun-plan-cn': 'StepFun Step Plan CN',
  xiaomi: 'Xiaomi MiMo',
  'xiaomi-token-plan-cn': 'Xiaomi MiMo Token Plan CN',
  'xiaomi-token-plan-sgp': 'Xiaomi MiMo Token Plan SGP',
  'xiaomi-token-plan-ams': 'Xiaomi MiMo Token Plan AMS',
  minimax: 'MiniMax',
  'minimax-cn': 'MiniMax CN',
  'minimax-token-plan': 'MiniMax Token Plan',
  'minimax-token-plan-cn': 'MiniMax Token Plan CN',
  moonshotai: 'Moonshot (Kimi)',
  'moonshotai-cn': 'Moonshot (Kimi) CN',
  'kimi-coding-global': 'Kimi Code',
  'kimi-coding': 'Kimi Code CN',
  'zai-api': 'Z.AI',
  'zai-api-cn': 'Zhipu (GLM) CN',
  zai: 'Z.AI Coding Plan',
  'zai-coding-cn': 'Zhipu Coding Plan CN',
  qwen: 'Qwen (DashScope)',
  'qwen-cn': 'Qwen (DashScope) CN',
  'qwen-token-plan': 'Qwen Token Plan Team',
  'qwen-token-plan-cn': 'Qwen Token Plan Team CN',
  'qwen-token-plan-individual': 'Qwen Token Plan Individual',
  'qwen-token-plan-individual-cn': 'Qwen Token Plan Individual CN',
  'volcengine-cn': 'Volcengine Ark CN',
  'volcengine-coding-cn': 'Volcengine Ark Coding Plan CN',
  byteplus: 'BytePlus ModelArk',
  'byteplus-coding': 'BytePlus ModelArk Coding Plan',
  siliconflow: 'SiliconFlow',
  'siliconflow-cn': 'SiliconFlow CN',
  'ant-ling': 'Ant Ling',
  'amazon-bedrock': 'Amazon Bedrock',
  azure: 'Azure OpenAI',
  baseten: 'Baseten',
  cerebras: 'Cerebras',
  'cloudflare-ai-gateway': 'Cloudflare AI Gateway',
  'cloudflare-workers-ai': 'Cloudflare Workers AI',
  fireworks: 'Fireworks AI',
  'github-copilot': 'GitHub Copilot',
  'google-vertex': 'Google Vertex AI',
  groq: 'Groq',
  huggingface: 'Hugging Face',
  meta: 'Meta',
  mistral: 'Mistral',
  nvidia: 'NVIDIA',
  radius: 'Radius',
  together: 'Together AI',
  typesafe: 'TypeSafe',
  'vercel-ai-gateway': 'Vercel AI Gateway',
})

const LEGACY_PLAN_NAMES = Object.freeze({
  'openai-chatgpt': 'ChatGPT (plan)',
  'xai-plan': 'xAI (plan)',
})

// Display names older releases stored on routes before the provider was rebranded.
// A stored name that only restates the old brand (or the provider id itself) migrates
// to the directory's current name instead of surfacing the retired one.
const LEGACY_BRAND_MATCHERS = Object.freeze({
  'xai-plan': /^xai(?:[\s-]+plan|\s*\(plan\))?$/i,
  xai: /^xai$/i,
})

export function displayNameOf(provider, fallback) {
  const known = typeof provider === 'string' && Object.hasOwn(PROVIDER_DISPLAY_NAMES, provider)
    ? PROVIDER_DISPLAY_NAMES[provider]
    : undefined
  if (typeof fallback === 'string' && fallback !== '' && fallback !== provider) {
    if (known !== undefined) {
      const trimmed = fallback.trim()
      if (LEGACY_PLAN_NAMES[provider] === fallback || LEGACY_PLAN_NAMES[provider] === trimmed) return known
      if (LEGACY_BRAND_MATCHERS[provider]?.test(trimmed) === true) return known
    }
    return fallback
  }
  return known ?? (typeof fallback === 'string' && fallback !== '' ? fallback : provider)
}

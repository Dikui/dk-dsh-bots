// Minimal one-time secret-ref pattern helpers (`secret-ref:<32hex>`) so HTTP
// endpoints can refuse raw one-time handles without depending on host secrets.
export const SECRET_REF_PREFIX = 'secret-ref:'
export const SECRET_REF_PATTERN = /^secret-ref:([0-9a-f]{32})$/
export const SECRET_REF_GLOBAL = /secret-ref:([0-9a-f]{32})/g

export function isSecretRef(value) {
  return typeof value === 'string' && SECRET_REF_PATTERN.test(value)
}

export function matchSecretRefs(text) {
  return [...String(text ?? '').matchAll(/secret-ref:([0-9a-f]{32})/g)]
}

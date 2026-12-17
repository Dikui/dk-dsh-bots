// Optional @deepseek-ai/dsh-tools bridge: uses DSH's native `defineTool` when
// loaded inside DeepSeek Harness, and falls back to a self-contained JSON-Schema
// compiler + argument validator when running standalone without DSH peers.
let dshDefineTool
try {
  ;({ defineTool: dshDefineTool } = await import('@deepseek-ai/dsh-tools'))
} catch {
  dshDefineTool = undefined
}

export const output = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

function compileParameterSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, raw] of Object.entries(spec ?? {})) {
    if (!raw || typeof raw !== 'object') continue
    const { required: isRequired, ...rest } = raw
    properties[key] = { ...rest }
    if (isRequired === true) required.push(key)
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  }
}

function validateArgsAgainstSchema(schema, args) {
  const violations = []
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return ['arguments must be an object']
  }
  for (const req of schema.required ?? []) {
    if (!Object.hasOwn(args, req) || args[req] === undefined) {
      violations.push(`${req} is required`)
    }
  }
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    const val = args[key]
    if (val === undefined) continue
    if (prop.type === 'string' && typeof val !== 'string') violations.push(`${key} must be a string`)
    else if (prop.type === 'boolean' && typeof val !== 'boolean') violations.push(`${key} must be a boolean`)
    else if (prop.type === 'number' && (typeof val !== 'number' || !Number.isFinite(val))) violations.push(`${key} must be a number`)
    else if (prop.type === 'integer' && (!Number.isInteger(val))) violations.push(`${key} must be an integer`)
    else if (prop.type === 'array' && !Array.isArray(val)) violations.push(`${key} must be an array`)
    if (Array.isArray(prop.enum) && !prop.enum.includes(val)) {
      violations.push(`${key} must be one of ${prop.enum.join(', ')}`)
    }
  }
  return violations
}

export function defineTool(options, customDefineTool = dshDefineTool) {
  if (typeof customDefineTool === 'function') {
    return customDefineTool(options)
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error(`defineTool(${options.name}): timeoutMs must be a positive finite number`)
  }
  const parameters = compileParameterSchema(options.parameters)
  const userExecute = options.execute
  const userRender = options.output?.render ?? output.render
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: options.output?.schema ?? output.schema,
      render: (args, value) => userRender(args, value),
      ...(options.output?.presentationMeta !== undefined
        ? { presentationMeta: (args, value) => options.output.presentationMeta(args, value) }
        : {}),
    },
    ...(options.deferLoading === true ? { deferLoading: true } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.guidance !== undefined ? { guidance: options.guidance } : {}),
    ...(options.host !== undefined ? { host: options.host } : {}),
    async execute(args, exec) {
      const violations = validateArgsAgainstSchema(parameters, args ?? {})
      if (violations.length > 0) {
        const error = new Error(`invalid arguments: ${violations.join('; ')}`)
        error.name = 'ToolArgsError'
        error.code = 'INVALID_ARGS'
        error.violations = violations
        throw error
      }
      return userExecute(args ?? {}, exec)
    },
  }
}

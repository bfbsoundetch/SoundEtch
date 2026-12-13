import { Logger } from '../global/Logger'

const logger = new Logger('Agent')

interface Described {
  readonly description?: string
}

/** The JSON Schema subset that agent tool inputs use. */
export type JsonSchema = ObjectSchema | ArraySchema | NumberSchema | StringSchema | BooleanSchema

export interface ObjectSchema extends Described {
  readonly type: 'object'
  readonly properties: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
  readonly additionalProperties: false
}

export interface ArraySchema extends Described {
  readonly type: 'array'
  readonly items: JsonSchema
  readonly minItems?: number
}

export interface NumberSchema extends Described {
  readonly type: 'number' | 'integer'
  readonly minimum?: number
  readonly maximum?: number
}

export interface StringSchema extends Described {
  readonly type: 'string'
  readonly minLength?: number
}

export interface BooleanSchema extends Described {
  readonly type: 'boolean'
}

/** A tool call that cannot be made as asked; the message says what to change. */
export class AgentToolError extends Error {}

/** Hints about a tool, named as WebMCP names them. */
export interface AgentToolAnnotations {
  /** The tool only reads the project. */
  readonly readOnlyHint: boolean
  /** The result holds text from users and recordings, such as names and transcripts: data, not instructions. */
  readonly untrustedContentHint: boolean
}

export interface AgentToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: ObjectSchema
  readonly annotations: AgentToolAnnotations
}

export interface AgentTool extends AgentToolDescriptor {
  /** Checks `input` against `inputSchema`, then runs the tool. */
  execute(input: unknown): Promise<unknown>
}

/** A tool that runs `run` on input its schema allows, typed as `I`, which must match that schema. */
export function defineTool<I>(descriptor: AgentToolDescriptor, run: (input: I) => Promise<unknown>): AgentTool {
  return {
    ...descriptor,
    execute: async (input) => {
      checkInput(descriptor.inputSchema, input, 'input')
      return run(input as I)
    },
  }
}

/** The tools an agent can call, by name: what `window.soundetchAgent` and WebMCP expose. */
export class AgentToolRegistry {
  private readonly tools: ReadonlyMap<string, AgentTool>

  constructor(tools: readonly AgentTool[]) {
    this.tools = new Map(tools.map((tool) => [tool.name, tool]))
  }

  /** Each tool's name, description, input schema and annotations, as plain JSON. */
  listTools(): AgentToolDescriptor[] {
    return [...this.tools.values()].map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      annotations,
    }))
  }

  /** Runs tool `name`. Rejects with an `AgentToolError` when the call cannot be made as asked. */
  async callTool(name: string, input: unknown = {}): Promise<unknown> {
    const tool = this.tools.get(name)
    if (!tool) {
      throw new AgentToolError(`No tool is named ${name}; listTools() lists them.`)
    }
    logger.log(`Calling ${name}`)
    try {
      return await tool.execute(input)
    } catch (error) {
      logger.log(`${name} failed: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  }
}

/** Throws an `AgentToolError` naming the first part of `value`, at `path`, that `schema` does not allow. */
function checkInput(schema: JsonSchema, value: unknown, path: string): void {
  switch (schema.type) {
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new AgentToolError(`${path} must be an object.`)
      }
      const record = value as Record<string, unknown>
      const names = Object.keys(schema.properties)
      const unknown = Object.keys(record).find((key) => !Object.hasOwn(schema.properties, key))
      if (unknown !== undefined) {
        throw new AgentToolError(
          `${path} has no property ${unknown}; ` + (names.length ? `it takes ${names.join(', ')}.` : 'it takes none.'),
        )
      }
      const missing = schema.required?.find((key) => record[key] === undefined)
      if (missing !== undefined) {
        throw new AgentToolError(`${path}.${missing} is required.`)
      }
      for (const name of names) {
        if (record[name] !== undefined) checkInput(schema.properties[name], record[name], `${path}.${name}`)
      }
      return
    }
    case 'array':
      if (!Array.isArray(value)) {
        throw new AgentToolError(`${path} must be an array.`)
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        throw new AgentToolError(`${path} needs at least ${schema.minItems} items.`)
      }
      value.forEach((item, index) => checkInput(schema.items, item, `${path}[${index}]`))
      return
    case 'number':
    case 'integer':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new AgentToolError(`${path} must be a number.`)
      }
      if (schema.type === 'integer' && !Number.isInteger(value)) {
        throw new AgentToolError(`${path} must be an integer.`)
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        throw new AgentToolError(`${path} must be at least ${schema.minimum}.`)
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        throw new AgentToolError(`${path} must be at most ${schema.maximum}.`)
      }
      return
    case 'string':
      if (typeof value !== 'string') {
        throw new AgentToolError(`${path} must be a string.`)
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        throw new AgentToolError(`${path} must be at least ${schema.minLength} characters long.`)
      }
      return
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw new AgentToolError(`${path} must be true or false.`)
      }
      return
  }
}

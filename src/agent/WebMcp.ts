import { AgentToolError, type AgentToolDescriptor, type AgentToolRegistry } from './AgentTool'

/** The part of WebMCP's `document.modelContext` that SoundEtch uses; see https://webmachinelearning.github.io/webmcp/. */
export interface ModelContext {
  registerTool(tool: ModelContextTool, options: { signal: AbortSignal }): Promise<void>
}

interface ModelContextTool extends AgentToolDescriptor {
  execute(input: unknown): Promise<unknown>
}

declare global {
  interface Document {
    /** WebMCP, where the browser implements it. */
    readonly modelContext?: ModelContext
  }
}

/**
 * Registers every tool of `registry` with WebMCP, so the browser's agent can call them. All or none:
 * when one registration fails, the others are unregistered before this rejects.
 */
export async function registerWebMcpTools(registry: AgentToolRegistry, modelContext: ModelContext): Promise<void> {
  const registration = new AbortController()
  try {
    await Promise.all(
      registry
        .listTools()
        .map((tool) =>
          modelContext.registerTool(
            { ...tool, execute: (input) => callTool(registry, tool.name, input) },
            { signal: registration.signal },
          ),
        ),
    )
  } catch (error) {
    registration.abort()
    throw error
  }
}

/**
 * Runs a tool for WebMCP. A call the agent can correct resolves with MCP's error result, since WebMCP
 * hands the agent a rejection only as an OperationError, without the message saying what to change.
 */
async function callTool(registry: AgentToolRegistry, name: string, input: unknown): Promise<unknown> {
  try {
    return await registry.callTool(name, input)
  } catch (error) {
    if (!(error instanceof AgentToolError)) throw error
    return { isError: true, content: [{ type: 'text', text: error.message }] }
  }
}

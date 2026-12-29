// Minimal type surface for the runtime-provided `@opencode/plugin` module.
// OpenCode injects this module when it loads local plugins; it is not an npm dependency.
declare module "@opencode/plugin" {
  export interface PluginDefinition {
    readonly id: string
    readonly setup: (context: any) => any
  }

  export const Plugin: {
    define(plugin: PluginDefinition): PluginDefinition
  }
}

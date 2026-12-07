import type { z } from 'zod';
import type { ImagePart, JsonSchema, PlatformContext, ShellInfo, TextPart, Usage } from '@zest/core';
import type { DesignGenerator } from '@zest/providers';
import type { PermissionCheck } from '@zest/permissions';
import type { BrowserManager, NamedViewport, PreviewManager } from '@zest/renderer';
import type { BackupStore, WorkspaceBoundary } from '@zest/workspace';

/** Everything a tool may use. Built once per run by the composition root. */
export interface ToolContext {
  workspace: WorkspaceBoundary;
  platform: PlatformContext;
  shell: ShellInfo;
  backups: BackupStore;
  /** Environment variables removed from every child process (credentials). */
  scrubEnv: readonly string[];
  fetchImpl?: typeof fetch;
  /** Browser and previews; absent when no browser is available, and the browser tools then say so. */
  renderer?: RendererServices;
  /** The design role for generate_design (a chat model or a design service); absent when none is configured. */
  design?: DesignServices;
}

export interface DesignServices {
  generator: DesignGenerator;
  /** Takes one generation from the run's budget; throws `budget_exceeded` when none is left. */
  takeGeneration(): void;
  /** Reports a generation's usage (for cost tracking). */
  recordUsage?(usage: Usage): void;
}

export interface RendererServices {
  browser: BrowserManager;
  previews: PreviewManager;
  /** This run's screenshot folder (.zest/screenshots/<run>). */
  screenshotDir: string;
  /** renderer.viewports; the first is the default. */
  viewports: readonly NamedViewport[];
  /** The preview section of the configuration. */
  preview: { command?: string; url?: string; startTimeoutMs: number };
}

/** Per-call additions: cancellation and progress. */
export interface ToolCallContext extends ToolContext {
  signal: AbortSignal;
  progress: (message: string) => void;
}

/**
 * The result of `prepare`: every permission the call needs, decided before
 * anything happens, and whatever `run` needs from the preparation.
 */
export interface Prepared<S> {
  checks: Array<Omit<PermissionCheck, 'tool'>>;
  state: S;
}

export type ModelContent = Array<TextPart | ImagePart>;

export interface ToolDefinition<I = unknown, O = unknown, S = unknown> {
  name: string;
  /** Written for the model: what the tool does, when to use it, what it returns. */
  description: string;
  input: z.ZodType<I>;
  /**
   * The input schema sent to the model, when it does not come from `input`:
   * an external (MCP) tool brings its own JSON Schema, and the server it
   * belongs to validates the arguments.
   */
  inputJsonSchema?: JsonSchema;
  output: z.ZodType<O>;
  /** No side effects; the agent may run it in parallel with other read-only calls. */
  readOnly: boolean;
  /** Upper bound for one call. Default 60 s. */
  timeoutMs?: number | ((input: I) => number);
  /** Resolves paths and states the permissions needed. Must not change anything. */
  prepare(input: I, ctx: ToolCallContext): Promise<Prepared<S>>;
  run(input: I, state: S, ctx: ToolCallContext): Promise<O>;
  /** What the model sees. Default: the output as JSON. */
  toModel?(output: O, input: I): ModelContent;
}

/** Keeps the generic parameters when collecting tools in an array. */
export function defineTool<I, O, S>(tool: ToolDefinition<I, O, S>): ToolDefinition<I, O, S> {
  return tool;
}

/** A tool of any input/output type, for registries. */
export type AnyTool = ToolDefinition<any, any, any>;

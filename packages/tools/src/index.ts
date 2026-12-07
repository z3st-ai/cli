import { manageAssetsTool } from './assets.js';
import { executeCommandTool } from './command.js';
import { editFileTool, listDirectoryTool, readFileTool, searchFilesTool, writeFileTool } from './files.js';
import { inspectProjectTool } from './project.js';
import { inspectDesignTokensTool } from './tokens.js';
import type { AnyTool } from './types.js';

export * from './types.js';
export * from './engine.js';
export * from './files.js';
export * from './project.js';
export * from './command.js';
export * from './assets.js';
export * from './tokens.js';
export * from './browser.js';
export * from './design.js';

/** Built-in tools that need only the workspace and the platform (no browser). */
export function workspaceTools(): AnyTool[] {
  return [
    readFileTool,
    writeFileTool,
    editFileTool,
    listDirectoryTool,
    searchFilesTool,
    inspectProjectTool,
    executeCommandTool,
    manageAssetsTool,
    inspectDesignTokensTool,
  ];
}

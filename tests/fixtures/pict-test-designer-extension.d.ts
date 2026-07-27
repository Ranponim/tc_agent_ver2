declare module "pict-test-designer-extension" {
  const extension: (api: {
    registerTool(tool: {
      execute(toolCallId: string, params: Record<string, unknown>): Promise<unknown>;
    }): void;
  }) => void;

  export default extension;
}

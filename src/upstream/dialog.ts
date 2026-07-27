import type { ApprovalDecision, ApprovalRequest } from "../contracts.js";
import type { UpstreamCommand, UpstreamEvent } from "./transport.js";

export type DialogMethod = "confirm" | "select" | "input" | "editor";

export interface UpstreamDialog {
  dialogId: string;
  method: DialogMethod;
  title?: string;
  message?: string;
  options?: string[];
  prefill?: string;
}

export function dialogFromEvent(event: UpstreamEvent): UpstreamDialog | undefined {
  const method = event.method;
  if (method !== "confirm" && method !== "select" && method !== "input" && method !== "editor") return undefined;
  return {
    dialogId: typeof event.id === "string" ? event.id : `extui_${Date.now()}`,
    method,
    ...(typeof event.title === "string" ? { title: event.title } : {}),
    ...(typeof event.message === "string" ? { message: event.message } : {}),
    ...(Array.isArray(event.options) ? { options: event.options.map(String) } : {}),
    ...(typeof event.prefill === "string" ? { prefill: event.prefill } : {})
  };
}

export function approvalRequestForDialog(dialog: UpstreamDialog): ApprovalRequest {
  return {
    subject: dialog.title ?? "Agent needs operator input",
    reason: dialog.message ?? `Agent requested a ${dialog.method} response`,
    evidence: dialog.options ?? [],
    editableFields: [dialog.method]
  };
}

export function responseForDecision(dialog: UpstreamDialog, decision: ApprovalDecision): UpstreamCommand {
  if (decision.kind === "rejected" || decision.kind === "cancelled") {
    return { id: dialog.dialogId, type: "extension_ui_response", cancelled: true };
  }
  if (decision.kind === "modified") {
    const value = decision.patch[dialog.method];
    if (dialog.method === "confirm") {
      const confirmed = value === true || value === "true";
      return { id: dialog.dialogId, type: "extension_ui_response", confirmed, value: confirmed };
    }
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`Modified ${dialog.method} dialog requires a non-empty '${dialog.method}' value`);
    }
    return { id: dialog.dialogId, type: "extension_ui_response", value };
  }
  if (dialog.method === "confirm") {
    return { id: dialog.dialogId, type: "extension_ui_response", confirmed: true, value: true };
  }
  return {
    id: dialog.dialogId,
    type: "extension_ui_response",
    value: dialog.prefill ?? dialog.options?.[0] ?? ""
  };
}

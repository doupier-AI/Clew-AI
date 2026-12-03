import type { ApiError } from "@clew/capture-contracts";
import { isWebsiteMode } from "../features/auth/website-session";

/** 网络层失败（服务停止、离线、连接被拒绝），与 HTTP 错误区分开。 */
export class NetworkError extends Error {
  constructor(message = "网络连接失败") {
    super(message);
    this.name = "NetworkError";
  }
}

/** 后端按统一结构返回的 HTTP 错误。逻辑判断只使用 code，不使用英文 message。 */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message || code);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
  }
}

export function parseApiErrorBody(body: unknown): { code: string; message: string } | undefined {
  if (!body || typeof body !== "object") return undefined;
  const error = (body as ApiError).error;
  if (!error || typeof error.code !== "string") return undefined;
  return { code: error.code, message: typeof error.message === "string" ? error.message : "" };
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 401 && error.code === "unauthorized";
}

export function isApiErrorCode(error: unknown, code: string): boolean {
  return error instanceof ApiRequestError && error.code === code;
}

export interface ErrorCopy {
  title: string;
  body: string;
}

/** 按错误 code 映射用户可见中文文案，不依赖后端英文 message 做逻辑判断。 */
export function apiErrorCopy(error: unknown): ErrorCopy {
  const website = isWebsiteMode();
  if (error instanceof NetworkError) {
    return {
      title: "连接失败",
      body: website
        ? "无法连接 Clew 服务，请检查网络状态后重试。"
        : "无法连接 Clew 服务。请确认 Clew 正在运行，然后重试。",
    };
  }
  if (error instanceof ApiRequestError) {
    switch (error.code) {
      case "unauthorized":
        return website
          ? { title: "登录状态已失效", body: "当前登录会话已过期，请刷新页面或重新登录后重试。" }
          : { title: "需要重新连接", body: "本机会话已失效，请重新连接 Clew；若仍无法使用，请检查浏览器是否允许本机 Cookie。" };
      case "local_access_denied":
        return website
          ? { title: "访问受限", body: "当前请求来源不被允许，请通过当前网站地址重新打开后重试。" }
          : { title: "来源被拒绝", body: "Clew 只允许本机页面访问，请打开服务启动时显示的本机地址。" };
      case "not_found":
        return { title: "没有找到", body: "请求的内容不存在或已经清理。" };
      case "invalid_request":
        return { title: "请求无效", body: "提交内容不符合要求，请调整后重试。" };
      case "model_route_unavailable":
        return { title: "聊天模型不可用", body: "当前聊天模型或凭证不可用。请在模型设置中修复聊天路由后重试。" };
      case "thinking_unavailable":
        return { title: "思考选项不可用", body: "当前所选模型不支持该思考档位，请重新选择思考选项或切换模型后重试。" };
      case "native_web_search_unavailable":
        return { title: "当前模型不能联网", body: "当前模型不支持原生联网搜索，请切换支持原生联网搜索的模型、配置外部搜索服务，或关闭联网后发送。" };
      case "mineru_unavailable":
        return website
          ? { title: "PDF 解析服务暂不可用", body: "当前在线 PDF 解析服务暂不可用，请稍后重试。" }
          : { title: "PDF 解析器不可用", body: "当前 Clew 运行环境没有 MinerU 解析服务。请重新启动正式 Clew 后再试。" };
      case "invalid_mineru_command":
        return { title: "解析器命令无效", body: "无法识别这次 MinerU 操作，请刷新页面后重试。" };
      case "project_not_found":
        return { title: "项目不存在", body: "目标项目已经不存在。请刷新列表后重新选择项目。" };
      case "node_busy":
        return { title: "节点正在回答", body: "该节点正在生成回答，请完成或停止当前任务后重试。问题、引用和附件已保留。" };
      case "node_deletion_busy":
        return { title: "节点仍在回答", body: "待删除的节点或子节点仍在生成回答，请先停止回答，再删除。" };
      case "node_deletion_changed":
        return { title: "删除范围已变化", body: "子节点范围已发生变化，本次未删除任何节点。请再次点击删除，确认最新范围。" };
      case "session_archived":
        return { title: "会话已归档", body: "请先取消归档，再修改会话或删除节点。" };
      case "answer_source_not_completed":
        return { title: "来源回答尚未完成", body: "只有正常完成的 AI 回答可以引用或作为新节点来源。请等待回答完成，或移除引用后再发送。问题和引用已保留。" };
      case "selection_source_changed":
        return { title: "引用来源已变化", body: "引用来源已变化或不可用，请重新选择引用，或移除引用后再发送。问题和引用已保留。" };
      case "citation_source_changed":
        return { title: "引用来源已变化", body: error.message };
      case "idempotency_key_conflict":
        return { title: "提交内容冲突", body: "本次请求与已保存的内容不同，请重新提交当前问题。" };
      case "session_busy":
        return { title: "会话仍在生成", body: "请先停止当前生成，再归档或移入回收站。" };
      case "session_in_trash":
        return { title: "会话已在回收站", body: "请先从回收站恢复会话，再进行此操作。" };
      case "session_not_trashed":
        return { title: "不能彻底删除", body: "只有回收站中的会话才能彻底删除。" };
      case "no_export_records":
        return { title: "没有可导出记录", body: "当前没有可导出的聊天运行记录。" };
      case "internal_error":
        return { title: "服务出现问题", body: "Clew 服务暂时出现错误，请稍后重试。" };
      default:
        return { title: "请求失败", body: "操作没有完成，请重试。" };
    }
  }
  return { title: "出现未知错误", body: "操作没有完成，请重试。" };
}

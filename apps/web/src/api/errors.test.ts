import { afterEach, describe, expect, it } from "vitest";
import { ApiRequestError, NetworkError, apiErrorCopy, isUnauthorized } from "./errors";
import { setWebsiteModeForTests } from "../features/auth/website-session";

describe("apiErrorCopy 错误文案映射", () => {
  afterEach(() => {
    setWebsiteModeForTests(false);
  });

  it("401 unauthorized 映射为重新连接文案", () => {
    const copy = apiErrorCopy(new ApiRequestError(401, "unauthorized", "unauthorized"));
    expect(copy.title).toBe("需要重新连接");
    expect(isUnauthorized(new ApiRequestError(401, "unauthorized", ""))).toBe(true);
    expect(isUnauthorized(new ApiRequestError(401, "request_failed", ""))).toBe(false);
  });

  it("404 not_found 映射为不存在文案", () => {
    expect(apiErrorCopy(new ApiRequestError(404, "not_found", "")).title).toBe("没有找到");
  });

  it("500 internal_error 映射为通用重试文案", () => {
    const copy = apiErrorCopy(new ApiRequestError(500, "internal_error", "db locked"));
    expect(copy.title).toBe("服务出现问题");
    expect(copy.body).toContain("重试");
  });

  it("403 local_access_denied 不提示绕过方式", () => {
    const copy = apiErrorCopy(new ApiRequestError(403, "local_access_denied", ""));
    expect(copy.title).toBe("来源被拒绝");
    expect(copy.body).toContain("本机");
  });

  it("400 thinking_unavailable 映射为明确的思考档位不可用文案", () => {
    const copy = apiErrorCopy(new ApiRequestError(400, "thinking_unavailable", "所选模型不支持当前思考选项，请重新选择。"));
    expect(copy.title).toBe("思考选项不可用");
    expect(copy.body).toContain("思考档位");
  });

  it("400 native_web_search_unavailable 使用供应商中性的准确提示", () => {
    const copy = apiErrorCopy(new ApiRequestError(400, "native_web_search_unavailable", ""));
    expect(copy.title).toBe("当前模型不能联网");
    expect(copy.body).not.toMatch(/OpenAI|Responses Web Search/i);
    expect(copy.body).toContain("原生联网搜索");
    expect(copy.body).toContain("外部搜索服务");
  });

  it("网络失败映射为连接失败文案", () => {
    expect(apiErrorCopy(new NetworkError()).title).toBe("连接失败");
  });

  it("未知错误有兜底文案", () => {
    expect(apiErrorCopy(new Error("boom")).title).toBe("出现未知错误");
    expect(apiErrorCopy(undefined).title).toBe("出现未知错误");
  });

  it("网站模式下不泄漏本机与正式 Clew 误导文案", () => {
    setWebsiteModeForTests(true, "user-1");
    for (const err of [
      new NetworkError(),
      new ApiRequestError(401, "unauthorized", ""),
      new ApiRequestError(403, "local_access_denied", ""),
      new ApiRequestError(503, "mineru_unavailable", ""),
    ]) {
      const copy = apiErrorCopy(err);
      expect(copy.title).not.toMatch(/本机|正式 Clew/);
      expect(copy.body).not.toMatch(/本机|正式 Clew|启动/);
    }
    expect(apiErrorCopy(new ApiRequestError(401, "unauthorized", "")).title).toBe("登录状态已失效");
  });
});

import { Agent, fetch as undiciFetch } from "undici";
import { lookup } from "node:dns";
import { isIP } from "node:net";
import { isPublicIpAddress } from "@clew/model-gateway";

/** Validate the addresses used by the socket, not only a prior DNS lookup. Redirects stay disabled. */
export function websiteModelNetwork(): { fetch: typeof fetch; close(): Promise<void> } {
  const dispatcher = new Agent({ connect: { lookup(hostname, options, callback) {
    lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) { callback(error, []); return; }
      if (!addresses.length || addresses.some(item => !isPublicIpAddress(item.address))) { callback(new Error("Provider host resolved to a non-public address"), []); return; }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  } } });
  return { fetch: async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (url.protocol !== "https:" || url.username || url.password || (isIP(host) && !isPublicIpAddress(host))) throw new Error("Provider requests require a public HTTPS endpoint");
    return await undiciFetch(url, { ...init, redirect: "error", dispatcher } as Parameters<typeof undiciFetch>[1]) as unknown as Response;
  }, close: () => dispatcher.close() };
}

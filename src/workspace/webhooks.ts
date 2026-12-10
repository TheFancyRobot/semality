import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { aborted } from "node:util";
import ipaddr from "ipaddr.js";
import { failure } from "../errors.ts";

export function publicAddress(value: string) {
  if (!ipaddr.isValid(value)) return false;
  const address = ipaddr.process(value);
  return (
    address.range() === "unicast" &&
    (address.kind() === "ipv4" ||
      (address as ipaddr.IPv6).match(ipaddr.IPv6.parse("2000::"), 3))
  );
}
export function endpoint(value: unknown) {
  if (typeof value !== "string" || value.length > 2048)
    throw failure(400, "invalid_webhook_url");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw failure(400, "invalid_webhook_url");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    (isIP(host)
      ? !publicAddress(host)
      : !host.includes(".") ||
        /(?:^|\.)(?:localhost|local|internal)\.?$/i.test(host))
  )
    throw failure(400, "invalid_webhook_url");
  return url;
}
export type DeliveryRequest = {
  url: string;
  secret: string;
  payload: {
    id: string;
    type: string;
    createdAt: string;
    data: Record<string, unknown>;
  };
};
export function signedRequest(
  { secret, payload }: DeliveryRequest,
  seconds = Math.floor(Date.now() / 1000),
) {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", secret)
    .update(seconds + "." + body)
    .digest("hex");
  return {
    body,
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      "semality-event-id": payload.id,
      "semality-timestamp": String(seconds),
      "semality-signature": "v1=" + signature,
    },
  };
}
export async function deliver(input: DeliveryRequest) {
  const url = endpoint(input.url);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const signal = AbortSignal.timeout(8000);
  const addresses = await Promise.race([
    lookup(host, { all: true, verbatim: true }),
    aborted(signal, url).then(() => {
      throw Error("Endpoint lookup timed out");
    }),
  ]);
  if (
    !addresses.length ||
    addresses.some((address) => !publicAddress(address.address))
  )
    throw Error("Unreachable endpoint");
  const { body, headers } = signedRequest(input);
  // Connect to the validated IP, retaining the original hostname for TLS and HTTP.
  return await new Promise<number>((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        headers,
        agent: false,
        family: addresses[0].family,
        lookup: (_hostname, _options, callback) =>
          callback(null, addresses[0].address, addresses[0].family),
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.destroy();
        resolve(status);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

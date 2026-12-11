// A separate worker keeps the memory-hard exchange off the browser UI thread.
import { client, ready } from "@serenity-kit/opaque";
self.onmessage = async ({ data }) => {
  try {
    await ready;
    const { operation, input } = data;
    const result =
      operation === "startRegistration"
        ? client.startRegistration(input)
        : operation === "finishRegistration"
          ? client.finishRegistration(input)
          : operation === "startLogin"
            ? client.startLogin(input)
            : operation === "finishLogin"
              ? client.finishLogin(input)
              : undefined;
    self.postMessage(result ?? null);
  } catch {
    self.postMessage(null);
  }
};

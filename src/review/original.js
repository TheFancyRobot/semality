export function originalURL(provider, value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port)
      return null;
    if (
      provider === "gmail" &&
      url.hostname === "mail.google.com" &&
      url.pathname.startsWith("/mail/")
    )
      return url.href;
    if (
      (provider === "hotmail" || provider === "microsoft365") &&
      ((provider === "hotmail" && url.hostname === "outlook.live.com") ||
        ["outlook.office.com", "outlook.office365.com"].includes(url.hostname)) &&
      /^\/(?:owa|mail)(?:\/|$)/i.test(url.pathname)
    )
      return url.href;
    return null;
  } catch {
    return null;
  }
}

export function providerOriginal(provider, id, webLink) {
  return originalURL(provider, provider === "gmail"
    ? "https://mail.google.com/mail/#all/" + encodeURIComponent(id)
    : webLink);
}

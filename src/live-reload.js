(() => {
  const script = document.currentScript;
  const endpoint = new URL("__live-reload", script.src);
  const documentRevision = script.dataset.document;
  let cssRevision = script.dataset.css;

  async function updateStyle(current, revision) {
    const next = current.cloneNode();
    const url = new URL(current.href);
    if (url.searchParams.get("__live") === revision) return;
    url.searchParams.set("__live", revision);
    next.href = url.href;
    await new Promise((resolve, reject) => {
      next.addEventListener("load", resolve, { once: true });
      next.addEventListener("error", () => {
        next.remove();
        reject();
      }, { once: true });
      current.after(next);
    });
    current.remove();
  }

  async function check() {
    try {
      const response = await fetch(endpoint, {
        cache: "no-store",
        signal: AbortSignal.timeout(3000),
      });
      if (response.status === 404) return;
      if (response.ok) {
        const revisions = await response.json();
        if (revisions.document !== documentRevision) {
          location.reload();
          return;
        }
        if (revisions.css !== cssRevision) {
          const reader = document.querySelector(".review-view")?.shadowRoot;
          const styles = [document, ...(reader ? [reader] : [])]
            .flatMap(root => [...root.querySelectorAll('link[rel="stylesheet"]')]);
          await Promise.all(styles.map(link => updateStyle(link, revisions.css)));
          cssRevision = revisions.css;
        }
      }
    } catch {
      // Retry if the server is restarting or the stylesheet is being saved.
    }
    setTimeout(check, 1000);
  }

  void check();
})();

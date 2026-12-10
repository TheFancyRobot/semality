(() => {
  const key = "semality.appearance";
  const systemDark = matchMedia("(prefers-color-scheme: dark)");
  const controls = new Set();
  function isDark() {
    const choice = document.documentElement.dataset.appearance;
    return choice === "system" ? systemDark.matches : choice === "dark";
  }
  function refresh() {
    for (const control of controls) control.refresh();
  }
  function apply(value) {
    const choice = value === "light" || value === "dark" ? value : "system";
    document.documentElement.dataset.appearance = choice;
    refresh();
  }
  function save(choice) {
    apply(choice);
    try {
      localStorage.setItem(key, choice);
    } catch {
      // The choice still applies to this page when storage is unavailable.
    }
  }
  try {
    apply(localStorage.getItem(key));
  } catch {
    apply("system");
  }
  window.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
  systemDark.addEventListener("change", refresh);
  customElements.define("semality-appearance", class extends HTMLElement {
    connectedCallback() {
      if (this.hasAttribute("toggle")) {
        this.innerHTML = '<button type="button" aria-label="Dark mode"><svg class="icon" aria-hidden="true"><use></use></svg></button>';
        this.firstElementChild.onclick = () => save(isDark() ? "light" : "dark");
      } else {
        this.innerHTML = '<label>Appearance<select><option value="system">Use system setting</option><option value="light">Light</option><option value="dark">Dark</option></select></label>';
        this.querySelector("select").onchange = event => save(event.target.value);
      }
      controls.add(this);
      this.refresh();
    }
    disconnectedCallback() {
      controls.delete(this);
    }
    refresh() {
      if (this.hasAttribute("toggle")) {
        const dark = isDark();
        const button = this.firstElementChild;
        button.setAttribute("aria-pressed", String(dark));
        button.title = dark ? "Switch to light mode" : "Switch to dark mode";
        button.querySelector("use").setAttribute("href", "/review/assets/icons.svg#" + (dark ? "sun" : "moon"));
      } else {
        this.querySelector("select").value = document.documentElement.dataset.appearance;
      }
    }
  });
})();

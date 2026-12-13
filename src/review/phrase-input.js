// Password inputs strip line breaks. Keep the words separate in a pasted backup.
export function pasteRecoveryPhrase(event) {
  const input = event.target;
  if (!input.matches?.("input[data-recovery-phrase]")) return;
  const text = event.clipboardData?.getData("text/plain");
  if (!text || !/[\r\n]/.test(text)) return;
  event.preventDefault();
  input.setRangeText(text.replace(/[\r\n]+/g, " "), input.selectionStart, input.selectionEnd, "end");
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** The long text and HTML editors' warning (fields/HtmlText.tsx, notebooks/LongText.tsx): light, so neither pulls in the other. */
/** Says why the editor stays open: the text is too large to save. Discard closes without a save. */
export function TooLargeBanner({ text, onDiscard }: { text: string; onDiscard: () => void }) {
  return (
    <div className="long-text-too-large error-text row" role="alert" style={{ gap: 12, padding: "8px 16px", alignItems: "center" }}>
      <span style={{ flex: 1 }}>Too large to save. {text}</span>
      <button className="btn ghost sm danger" onClick={onDiscard}>Discard changes</button>
    </div>
  );
}

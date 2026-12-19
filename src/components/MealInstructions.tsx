export default function MealInstructions({ notes }: { notes?: string[] | null }) {
  if (!notes?.some(Boolean)) return null;
  return (
    <div className="mt-1 text-sm text-brand-plum [overflow-wrap:anywhere]">
      <strong>Special instructions</strong>
      {notes.map((note, index) => note && (
        <p className="whitespace-pre-wrap" key={index}>
          {notes.length > 1 && `Portion ${index + 1} · `}{note}
        </p>
      ))}
    </div>
  );
}

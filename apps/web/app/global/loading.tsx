export default function Loading() {
  return (
    <main className="p-8">
      <p role="status" aria-live="polite" className="text-sm text-muted">
        Loading authorized global read models…
      </p>
    </main>
  );
}

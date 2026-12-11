export default function HomePage() {
  return (
    <main className="min-h-screen flex items-center justify-center p-6">
      <div className="max-w-lg w-full rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
        <span className="inline-flex items-center rounded-full bg-indigo-50 px-3 py-1 text-xs font-semibold text-indigo-700">
          ViralLens
        </span>
        <h1 className="mt-4 text-2xl font-bold tracking-tight text-slate-900">
          Grounded Document Intelligence
        </h1>
        <p className="mt-2 text-sm text-slate-600">
          Workspace scaffolded with strict TypeScript, PostgreSQL + pgvector, and tenant-isolated
          JWT authentication.
        </p>
      </div>
    </main>
  );
}

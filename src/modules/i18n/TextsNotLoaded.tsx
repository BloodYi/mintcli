import { Button } from '@/shared/ui/Button';

/** Rendered by main.tsx in place of the app when no language could be downloaded, so it brings its own text. */
export function TextsNotLoaded() {
  return (
    <main role="alert" className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background p-6 text-center text-sm text-foreground">
      <p>mintcli could not be loaded. Please check your connection.</p>
      <Button onClick={() => window.location.reload()}>Try again</Button>
    </main>
  );
}

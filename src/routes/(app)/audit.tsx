import { For, onMount, createSignal } from "solid-js";
import { PageHeader } from "~/components/page-header";
import { Card } from "~/components/ui/card";

type AuditEvent = { id: string; actorId: string; action: string; resource: string; result: string; createdAt: string };

export default function AuditPage() {
  const [events, setEvents] = createSignal<AuditEvent[]>([]);
  onMount(async () => { const response = await fetch("/api/audit"); if (response.ok) setEvents(((await response.json()) as { events: AuditEvent[] }).events); });
  return <div class="space-y-6"><PageHeader title="Audit history" subtitle="Recent authenticated control-plane changes." />
    <Card class="divide-y divide-border/70 p-6"><For each={events()} fallback={<p class="text-sm text-muted-foreground">No audit events yet.</p>}>
      {(event) => <div class="grid gap-1 py-3 text-sm sm:grid-cols-4"><span>{event.action}</span><span>{event.resource}</span><span>{event.result}</span><span class="text-muted-foreground">{event.createdAt}</span></div>}
    </For></Card></div>;
}

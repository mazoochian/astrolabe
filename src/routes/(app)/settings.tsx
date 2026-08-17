import { Mail, Moon, Save, Server, Sun, User } from "lucide-solid";
import { createSignal, For, onMount, Show } from "solid-js";
import { PageHeader } from "~/components/page-header";
import { useTheme } from "~/components/theme-provider";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import type { User as AccountUser } from "~/lib/user-store";
import { cn } from "~/lib/utils";
import { parseBackendHealthResponse } from "./settings-backend-health";

const themes = ["light", "dark"] as const;
const backends = [
  { id: "sqlite", name: "SQLite (Local)", description: "Built-in database, no external dependencies" },
  { id: "coredns", name: "CoreDNS", description: "High-performance DNS server with plugin architecture" },
  { id: "dnsmasq", name: "Dnsmasq", description: "Lightweight DNS forwarder and DHCP server" },
] as const;

export default function SettingsPage() {
  const { theme, setTheme } = useTheme();
  const [user, setUser] = createSignal<AccountUser | null>(null);
  const [displayName, setDisplayName] = createSignal("");
  const [email, setEmail] = createSignal("");
  const [defaultTtl, setDefaultTtl] = createSignal("Auto");
  const [proxyByDefault, setProxyByDefault] = createSignal(true);
  const [dnsBackend, setDnsBackend] = createSignal<"sqlite" | "coredns" | "dnsmasq">("sqlite");
  const [saving, setSaving] = createSignal(false);
  const [message, setMessage] = createSignal("");
  const [backendHealth, setBackendHealth] = createSignal<Record<string, string>>( {} );
  const [coreDnsConfig, setCoreDnsConfig] = createSignal({ configDir: "config", zonesDir: "zones", reloadUrl: "http://127.0.0.1:8080", nameservers: "ns1.example.com", soaAdmin: "hostmaster.example.com", defaultTtl: "300" });
  const [dnsmasqConfig, setDnsmasqConfig] = createSignal({ configDir: "conf.d", mainConfigPath: "dnsmasq.conf", apiUrl: "http://127.0.0.1:8081", apiUser: "", apiPassword: "" });

  onMount(async () => {
    try {
      const data = await request<{ user: AccountUser }>("/api/settings");
      setUser(data.user);
      setDisplayName(data.user.displayName);
      setEmail(data.user.email);
      setDefaultTtl(data.user.defaultTtl);
      setProxyByDefault(data.user.proxyByDefault);
      setDnsBackend(data.user.dnsBackend);
      setTheme(data.user.theme);
      const configured = await request<{ backends: Array<{ type: string; configured: boolean; config: Record<string, unknown> | null }> }>("/api/backends");
      setBackendHealth(Object.fromEntries(configured.backends.map((backend) => [backend.type, backend.configured ? "Configured" : "Not configured"])));
      const core = configured.backends.find((backend) => backend.type === "coredns")?.config;
      if (core) setCoreDnsConfig({ configDir: String(core.configDir ?? ""), zonesDir: String(core.zonesDir ?? ""), reloadUrl: String(core.reloadUrl ?? ""), nameservers: Array.isArray(core.nameservers) ? core.nameservers.join(", ") : "", soaAdmin: String(core.soaAdmin ?? ""), defaultTtl: String(core.defaultTtl ?? 300) });
      const dnsmasq = configured.backends.find((backend) => backend.type === "dnsmasq")?.config;
      if (dnsmasq) setDnsmasqConfig({ configDir: String(dnsmasq.configDir ?? ""), mainConfigPath: String(dnsmasq.mainConfigPath ?? ""), apiUrl: String(dnsmasq.apiUrl ?? ""), apiUser: String(dnsmasq.apiUser ?? ""), apiPassword: String(dnsmasq.apiPassword ?? "") });
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "Unable to load account settings.");
    }
  });

  const save = async () => {
    setSaving(true);
    setMessage("");
    try {
      const selectedBackend = dnsBackend();
      if (selectedBackend !== "sqlite") await saveBackend(selectedBackend);
      const data = await request<{ user: AccountUser }>("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          displayName: displayName(),
          email: email(),
          theme: theme(),
          defaultTtl: defaultTtl(),
          proxyByDefault: proxyByDefault(),
          dnsBackend: dnsBackend(),
        }),
      });
      setUser(data.user);
      setMessage("Settings saved.");
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "Unable to save account settings.");
    } finally {
      setSaving(false);
    }
  };

  const saveBackend = async (type: "coredns" | "dnsmasq") => {
    const config = type === "coredns"
      ? { ...coreDnsConfig(), nameservers: coreDnsConfig().nameservers.split(",").map((value) => value.trim()).filter(Boolean), defaultTtl: Number(coreDnsConfig().defaultTtl) }
      : dnsmasqConfig();
    await request("/api/backends", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type, config }) });
    setBackendHealth((current) => ({ ...current, [type]: "Configured" }));
  };

  const testBackend = async (type: string) => {
    try {
      const response = await fetch("/api/backends", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type }),
      });
      const health = await parseBackendHealthResponse(response);
      setBackendHealth((current) => ({ ...current, [type]: health }));
    } catch {
      setBackendHealth((current) => ({ ...current, [type]: "Unable to test backend." }));
    }
  };

  return (
    <div class="space-y-6">
      <PageHeader title="Settings" subtitle="Manage your account, appearance, and API access." />

      <Show when={message()}>
        <div class="neo-inset rounded-xl px-4 py-3 text-sm text-muted-foreground">{message()}</div>
      </Show>

      <Card class="space-y-6 p-6">
        <div>
          <h2 class="text-base font-semibold">Appearance</h2>
          <p class="mt-1 text-xs text-muted-foreground">Choose your preferred color scheme.</p>
          <div class="neo-inset mt-4 flex gap-1 p-1">
            <For each={themes}>
              {(t) => (
                <button
                  onClick={() => setTheme(t)}
                  class={cn(
                    "flex flex-1 items-center justify-center gap-2 rounded-lg px-4 py-3 text-sm transition-all",
                    theme() === t ? "neo-sm text-primary" : "text-muted-foreground",
                  )}
                >
                  {t === "dark" ? <Moon class="size-4" /> : <Sun class="size-4" />}
                  {t.charAt(0).toUpperCase() + t.slice(1)}
                </button>
              )}
            </For>
          </div>
          <Show when={dnsBackend() === "coredns"}>
            <BackendFields title="CoreDNS configuration" values={coreDnsConfig()} setValues={setCoreDnsConfig} fields={[["configDir", "Config directory (relative)"], ["zonesDir", "Zones directory (relative)"], ["reloadUrl", "Local reload API URL"], ["nameservers", "Nameservers (comma separated)"], ["soaAdmin", "SOA administrator"], ["defaultTtl", "Default TTL"]]} />
          </Show>
          <Show when={dnsBackend() === "dnsmasq"}>
            <BackendFields title="dnsmasq configuration" values={dnsmasqConfig()} setValues={setDnsmasqConfig} fields={[["configDir", "Config directory (relative)"], ["mainConfigPath", "Main config path (relative)"], ["apiUrl", "Local/private API URL"], ["apiUser", "API user"], ["apiPassword", "API password (blank preserves existing)"]]} secret="apiPassword" />
          </Show>
        </div>

        <div class="border-t border-border/70 pt-6">
          <h2 class="text-base font-semibold">Account</h2>
          <p class="mt-1 text-xs text-muted-foreground">Update your profile information.</p>
          <div class="mt-4 grid gap-4 sm:grid-cols-2">
            <label class="neo-inset flex items-center gap-3 px-4 py-3">
              <User class="size-4 text-muted-foreground" />
              <Input
                value={displayName()}
                onInput={(event) => setDisplayName(event.currentTarget.value)}
                placeholder="Display name"
                disabled={!user()}
              />
            </label>
            <label class="neo-inset flex items-center gap-3 px-4 py-3">
              <Mail class="size-4 text-muted-foreground" />
              <Input
                type="email"
                value={email()}
                onInput={(event) => setEmail(event.currentTarget.value)}
                placeholder="Email address"
                disabled={!user()}
              />
            </label>
          </div>
        </div>

        <div class="border-t border-border/70 pt-6">
          <h2 class="text-base font-semibold">Zone Settings</h2>
          <p class="mt-1 text-xs text-muted-foreground">Configure defaults for new zones.</p>
          <div class="mt-4 space-y-3">
            <label class="neo-inset flex items-center justify-between px-4 py-3">
              <span class="text-sm">Default TTL: Auto</span>
              <select
                value={defaultTtl()}
                onChange={(event) => setDefaultTtl(event.currentTarget.value)}
                class="neo-pressable bg-transparent px-3 py-1.5 text-sm outline-none"
              >
                <For each={["Auto", "5 min", "1 hour", "4 hours"]}>
                  {(ttl) => <option>{ttl}</option>}
                </For>
              </select>
            </label>
            <label class="neo-inset flex items-center justify-between px-4 py-3">
              <span class="text-sm">Proxy new records by default</span>
              <input
                type="checkbox"
                checked={proxyByDefault()}
                onChange={(event) => setProxyByDefault(event.currentTarget.checked)}
                class="accent-primary"
              />
            </label>
          </div>
        </div>

        <div class="border-t border-border/70 pt-6">
          <h2 class="text-base font-semibold">DNS Backend</h2>
          <p class="mt-1 text-xs text-muted-foreground">Select the DNS server backend for your zones.</p>
          <div class="mt-4 space-y-2">
            <For each={backends}>
              {(backend) => (
                <label class="neo-inset flex items-center gap-3 px-4 py-3 cursor-pointer transition-all hover:bg-accent/50">
                  <input
                    type="radio"
                    name="dnsBackend"
                    value={backend.id}
                    checked={dnsBackend() === backend.id}
                    onChange={() => setDnsBackend(backend.id)}
                    class="accent-primary"
                  />
                  <Server class="size-4 text-primary" />
                  <div class="flex-1 min-w-0">
                    <p class="text-sm font-medium truncate">{backend.name}</p>
                    <p class="text-xs text-muted-foreground truncate">{backend.description}</p>
                    <p class="text-xs text-muted-foreground">{backend.id === "sqlite" ? "Healthy (built in)" : backendHealth()[backend.id]}</p>
                  </div>
                  <Show when={backend.id !== "sqlite"}>
                    <Button type="button" onClick={() => void testBackend(backend.id)}>Test</Button>
                  </Show>
                </label>
              )}
            </For>
          </div>
        </div>

        <div class="flex justify-end border-t border-border/70 pt-6">
          <Button onClick={save} disabled={!user() || saving()}>
            <Save class="size-4" />
            {saving() ? "Saving…" : "Save settings"}
          </Button>
        </div>
      </Card>
    </div>
  );
}

function BackendFields(props: { title: string; values: Record<string, string>; setValues: (value: Record<string, string>) => void; fields: string[][]; secret?: string }) {
  return <div class="neo-inset mt-4 space-y-3 p-4"><h3 class="text-sm font-medium">{props.title}</h3><div class="grid gap-3 sm:grid-cols-2">
    <For each={props.fields}>{([key, label]) => <label class="space-y-1 text-xs text-muted-foreground"><span>{label}</span><Input type={key === props.secret ? "password" : "text"} value={props.values[key] ?? ""} onInput={(event) => props.setValues({ ...props.values, [key]: event.currentTarget.value })} /></label>}</For>
  </div></div>;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const data = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? "The request failed.");
  return data;
}

import { ArrowUpRight } from "lucide-react";
import type { ServiceState, TileSpec } from "../../shared/types";
import { Avatar } from "../components/Avatar";
import { Glyph } from "../components/Glyph";
import { MORSE_TAKE, Morse } from "../components/Morse";
import { Tile } from "../components/Tile";
import { duration } from "../lib/format";
import { useNow } from "../lib/hooks";
import { serviceLink, serviceStatus } from "../lib/status";

interface ServicesTileProps {
  spec: TileSpec;
  services: ServiceState[];
  order: number;
}

/** Services in their configured order, gathered under their group names where they have them. */
function grouped(services: ServiceState[]): { name: string | null; items: ServiceState[] }[] {
  const groups: { name: string | null; items: ServiceState[] }[] = [];
  for (const service of services) {
    let group = groups.find((g) => g.name === service.group);
    if (!group) {
      group = { name: service.group, items: [] };
      groups.push(group);
    }
    group.items.push(service);
  }
  return groups;
}

export function ServicesTile({ spec, services, order }: ServicesTileProps) {
  const now = useNow(30_000);
  const up = services.filter((s) => s.status === "up").length;
  const settled = services.filter((s) => s.status !== "pending").length;

  return (
    <Tile spec={spec} label="Services" grow order={order}>
      <div className="tile-body !p-0">
        <header className="flex items-baseline justify-between gap-3 px-5 pt-4 pb-2">
          <h2 className="tile-title">Services</h2>
          {settled > 0 && (
            <span className="meta">
              {up} of {services.length} up
            </span>
          )}
        </header>
        {services.length === 0 ? (
          <div className="grid flex-1 place-items-center px-6 pb-6 text-center">
            <div>
              <p className="text-[14px] text-ink-2">No services yet</p>
              <p className="meta mt-1">Add some under services in moorse.yaml</p>
            </div>
          </div>
        ) : (
          <div className="scroll-y min-h-0 flex-1 px-3 pb-3">
            {grouped(services).map((group) => (
              <section key={group.name ?? ""} className="mt-1.5 first:mt-0">
                {group.name && (
                  <h3 className="px-2 py-1 text-[12px] leading-4 text-ink-3">{group.name}</h3>
                )}
                <ul>
                  {group.items.map((service) => (
                    <Row key={service.id} service={service} now={now} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </Tile>
  );
}

function Row({ service, now }: { service: ServiceState; now: number }) {
  const status = serviceStatus(service);
  const link = serviceLink(service);
  const held = service.since ? duration(Math.max(0, now - service.since)) : null;
  const recent = service.history.slice(-MORSE_TAKE);
  const misses = recent.filter((point) => !point.ok).length;
  const down = service.status === "down";
  const missNote =
    service.status === "up" && misses > 0
      ? ` · ${misses} ${misses === 1 ? "miss" : "misses"} in last ${recent.length}`
      : "";
  const errorNote = down && service.message ? ` · ${service.message}` : "";
  const tip =
    service.status === "pending"
      ? `Checking ${service.target}`
      : `${service.target} · ${status.label.toLowerCase()}${held ? ` for ${held}` : ""}${errorNote}${missNote}`;

  const body = (
    <>
      <Glyph shape={status.shape} tone={status.tone} />
      <Avatar name={service.name} icon={service.icon} size={20} dim={down} />
      <span className="min-w-0 flex-1 truncate text-[14px]">
        {service.name}
        <span className="sr-only">
          , {status.label}
          {service.status === "up" && misses > 0
            ? `, ${misses} ${misses === 1 ? "miss" : "misses"} in last ${recent.length}`
            : ""}
        </span>
      </span>
      <Morse history={service.history} />
      <span
        className={`meta w-[72px] flex-none truncate text-right ${down ? "tone-bad" : "text-ink-2"}`}
      >
        {service.status === "up" && service.latency !== null
          ? `${service.latency} ms`
          : down
            ? (service.message ?? "Down")
            : ""}
      </span>
      <ArrowUpRight
        size={16}
        strokeWidth={1.5}
        aria-hidden="true"
        className={`flex-none text-ink-3 ${link ? "" : "invisible"}`}
      />
    </>
  );

  return (
    <li>
      {link ? (
        <a
          className="row"
          href={link}
          target="_blank"
          rel="noreferrer"
          data-down={down ? "" : undefined}
          data-tip={tip}
        >
          {body}
        </a>
      ) : (
        <div className="row" data-down={down ? "" : undefined} data-tip={tip}>
          {body}
        </div>
      )}
    </li>
  );
}

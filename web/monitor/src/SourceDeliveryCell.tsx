import type { SourceDelivery } from "./monitor-b1-contract.ts";

// PA-09: how MonitorBot can read one source. Unusable sources always read 未启用.
export function SourceDeliveryCell({ delivery }: { delivery?: SourceDelivery | undefined }) {
  if (!delivery) return <>—</>;
  return <>
    {delivery.label}
    {delivery.reason && <details className="source-reason"><summary>查看说明</summary><small>{delivery.reason}</small></details>}
  </>;
}

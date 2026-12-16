import { SourceAdapterError, type JsonRecord, type SourceAdapter } from "./contract.ts";
import { FixtureSourceAdapter } from "./fixture.ts";
import { isLocalSourceRef, LOCAL_FILE_SCHEME, LocalFileSourceAdapter, LocalGitSourceAdapter } from "./local.ts";
import { isPluginSourceRef, PluginHttpSourceAdapter, type PluginSourceOptions } from "./plugin.ts";
import {
  isSimulatedUserSourceRef,
  SimulatedUserSourceAdapter,
} from "./simulated-user.ts";

export interface RegisteredSourceAdapterOptions {
  sourceId: string;
  sourceRef: string;
  objectType: string;
  scope: JsonRecord;
  sampleEvents?: unknown[];
  observedAt: string | null;
  freshnessSeconds: number | null;
  cadenceSeconds?: number;
  /** D9: a source plugin's manifest and keys (plugin:// refs), read by the caller from the database. */
  plugin?: PluginSourceOptions["plugin"];
}

export function isLocalSyntheticSourceEnvironment(environment = process.env.NODE_ENV): boolean {
  return environment === "development" || environment === "test";
}

export function createRegisteredSourceAdapter(
  options: RegisteredSourceAdapterOptions,
  environment = process.env.NODE_ENV,
): SourceAdapter {
  if (isSimulatedUserSourceRef(options.sourceRef)) {
    if (!isLocalSyntheticSourceEnvironment(environment)) {
      throw new SourceAdapterError("SOURCE_NOT_READY", "The simulated user source is available only in development and test environments.");
    }
    if (options.sampleEvents && options.sampleEvents.length > 0) {
      throw new SourceAdapterError("SOURCE_CONFIGURATION_INVALID", "The simulated user source generates its own events; sampleEvents must be empty.");
    }
    return new SimulatedUserSourceAdapter({
      sourceId: options.sourceId,
      sourceRef: options.sourceRef,
      objectType: options.objectType,
      scope: options.scope,
      observedAt: options.observedAt,
      freshnessSeconds: options.freshnessSeconds,
      ...(options.cadenceSeconds === undefined ? {} : { cadenceSeconds: options.cadenceSeconds }),
    });
  }
  if (isLocalSourceRef(options.sourceRef)) {
    if (options.sampleEvents && options.sampleEvents.length > 0) {
      throw new SourceAdapterError("SOURCE_CONFIGURATION_INVALID", "A local source reads its own file or repository; sampleEvents must be empty.");
    }
    const local = { sourceId: options.sourceId, sourceRef: options.sourceRef, scope: options.scope, freshnessSeconds: options.freshnessSeconds };
    return options.sourceRef.startsWith(LOCAL_FILE_SCHEME) ? new LocalFileSourceAdapter(local) : new LocalGitSourceAdapter(local);
  }
  if (isPluginSourceRef(options.sourceRef)) {
    if (!options.plugin) throw new SourceAdapterError("SOURCE_NOT_READY", "这个插件没有在用（ACTIVE），读不了。");
    return new PluginHttpSourceAdapter({ sourceId: options.sourceId, sourceRef: options.sourceRef, scope: options.scope,
      freshnessSeconds: options.freshnessSeconds, plugin: options.plugin });
  }
  if (!options.sourceRef.startsWith("fixture://")) {
    throw new SourceAdapterError("SOURCE_NOT_READY", "No source adapter is registered for this source reference.");
  }
  return new FixtureSourceAdapter({
    sourceId: options.sourceId,
    scope: options.scope,
    records: options.sampleEvents ?? [],
    observedAt: options.observedAt,
    freshnessSeconds: options.freshnessSeconds,
  });
}

import { resolveProviderSyntheticAuthWithPlugin } from "../plugins/provider-runtime.js";
import * as catalogAuth from "./models-config.providers.secrets.js";

const live = {
  resolveSyntheticAuth: (params: Parameters<typeof resolveProviderSyntheticAuthWithPlugin>[0]) =>
    resolveProviderSyntheticAuthWithPlugin(params),
};
export const createProviderApiKeyResolver = catalogAuth.createProviderApiKeyResolver.bind(
  null,
  live,
);
export const createProviderAuthResolver = catalogAuth.createProviderAuthResolver.bind(null, live);
export const createProviderApiKeyResolverFromPreparedCredentials =
  catalogAuth.createProviderApiKeyResolverFromPreparedCredentials.bind(null, live);

import type { LocaleParams } from "@/i18n/params";
import { AppMessages, appMetadata } from "@/app/app/app-messages";
import { OpenRouterCallbackView } from "@/app/app/openrouter/callback/openrouter-callback-view";

/**
 * The OpenRouter OAuth callback route. See openrouter-callback-view.tsx's doc
 * comment for why the actual component lives there and this file takes
 * nothing.
 */
export const generateMetadata = ({ params }: LocaleParams) => appMetadata(params, "/app/openrouter/callback");

export default function OpenRouterCallbackPage({ params }: LocaleParams) {
  return <AppMessages page="/app/openrouter/callback" params={params}><OpenRouterCallbackView /></AppMessages>;
}

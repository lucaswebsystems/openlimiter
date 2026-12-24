import type { LocaleParams } from "@/i18n/params";
import { AppMessages, appMetadata } from "@/app/app/app-messages";
import { CliPageView } from "@/app/app/cli/cli-page-view";

/**
 * The CLI approve page's route. See cli-page-view.tsx's doc comment for why
 * the actual component lives there and this file takes nothing: Next's
 * generated route type check refuses both a page module with extra exports
 * and a default export with extra props.
 */
export const generateMetadata = ({ params }: LocaleParams) => appMetadata(params, "/app/cli");

export default function CliPage({ params }: LocaleParams) {
  return <AppMessages page="/app/cli" params={params}><CliPageView /></AppMessages>;
}

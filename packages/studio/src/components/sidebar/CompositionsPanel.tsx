import type { ComponentProps } from "react";
import { resolveMasterCompositionPath } from "../../utils/studioUrlState";
import { CompositionsTab } from "./CompositionsTab";

type Props = Omit<ComponentProps<typeof CompositionsTab>, "masterCompositionPath">;

/** The Compositions dock panel body; the root badge comes from the filtered composition list. */
export function CompositionsPanel(props: Props) {
  const master = resolveMasterCompositionPath(props.compositions);
  return (
    <CompositionsTab
      {...props}
      masterCompositionPath={master}
      previewedComposition={props.previewedComposition ?? master}
    />
  );
}

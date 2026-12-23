import { inStudioEdit, openTrackedStudioEdit } from "../../utils/studioPendingEdits";

type SetStyle = (property: string, value: string) => void | Promise<unknown>;

// The properties one control sets are one edit, so every write claims under its id.
export function commitStyleUpdates(
  onSetStyle: SetStyle,
  updates: Array<[property: string, value: string]>,
): Promise<void> {
  return openTrackedStudioEdit(async (editIds) => {
    for (const [property, value] of updates) {
      await inStudioEdit(editIds, () => onSetStyle(property, value));
    }
  });
}

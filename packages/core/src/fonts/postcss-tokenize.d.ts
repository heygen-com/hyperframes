declare module "postcss/lib/tokenize" {
  import type { Input } from "postcss";

  export default function tokenize(
    input: Input,
    options: { ignoreErrors: boolean },
  ): {
    endOfFile(): boolean;
    nextToken(): [type: string, value: string, start: number];
  };
}

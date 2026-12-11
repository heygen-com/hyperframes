import type { ModelFile } from "./modelFile.js";

export const COHERE_MODEL = "cohere-transcribe-2.0";
export const COHERE_INSTALL = "hyperframes models install cohere";
const languages = "ar de el en es fr it ja ko nl pl pt vi zh".split(" ");

export function cohereLanguage(language = "auto"): string {
  const hint = language.trim().toLowerCase().split(/[-_]/, 1)[0] ?? "";
  if (hint === "auto" || languages.includes(hint)) return hint;
  throw new Error(
    `Cohere does not support language "${language}". Use auto or one of: ${languages.join(", ")}.`,
  );
}

export const COHERE_MODEL_URL =
  "https://huggingface.co/nativ-community/cohere-transcribe-2.0-5bit/resolve/83b7065bc67e5b70496701e4a6dc118876bec4fd";

export const COHERE_MODEL_FILES: readonly ModelFile[] = [
  {
    name: "alignment_tokenizer/tokenizer.json",
    bytes: 1639617,
    sha256: "f8cc0473d6eddf38289a2084c3a12bbf211911ff95819fe5f3ee43c113bb1587",
  },
  {
    name: "alignment_tokenizer/tokenizer_config.json",
    bytes: 269,
    sha256: "0c661b8af99274bf302673793b8e85ae90050d330a8be42cf121f61c64c75f68",
  },
  {
    name: "chat_template.jinja",
    bytes: 1921,
    sha256: "54a355aeca36937a3152140f93316847497717c68bdcbd534ec0db154812746c",
  },
  {
    name: "config.json",
    bytes: 2424,
    sha256: "e295be64ae20af4290023c755f8bcd0976e902ac103a48e929c2abea283b9639",
  },
  {
    name: "generation_config.json",
    bytes: 250,
    sha256: "66f1c7bee7c16a0ec29b660a9c178693aa3aebc527b5b49491eae5485f947bf4",
  },
  {
    name: "model.safetensors",
    bytes: 1859777134,
    sha256: "628aa4838a4b71abe54be04d4b40915272e9012d43d415ba2f8dfb16de7eed4c",
  },
  {
    name: "model.safetensors.index.json",
    bytes: 238569,
    sha256: "22a3ecfbe4140e586a867215952ab7baf14869667afb9ea7ab4cc0b881134e1a",
  },
  {
    name: "processor_config.json",
    bytes: 1187,
    sha256: "c6b8badb39b4621af0348edf9c2fca088ff178d8b6e664933c5023ced493b773",
  },
  {
    name: "special_tokens_map.json",
    bytes: 4086,
    sha256: "d385b32b139031cd70ae6d5010b6ad47803e4e5e672418a8e2a10353eddb09bf",
  },
  {
    name: "tokenizer.json",
    bytes: 1816684,
    sha256: "e1d0e811976d86979b8d4320d26b52c626b45588b1d9bb39846613bdb054fee5",
  },
  {
    name: "tokenizer_config.json",
    bytes: 4238,
    sha256: "9acb489676f6933e83f121cb0974d1f055b283dca5b7bf7c99cc647c7942abc3",
  },
];

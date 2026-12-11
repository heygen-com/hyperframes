// MLX Audio 0.6.10 decodes CJK byte-fallback tokens one at a time.
// https://github.com/huggingface/transformers/issues/51851
export const COHERE_CJK_ALIGNMENT = `
from itertools import groupby

from mlx_audio.stt.models.cohere_asr_v2 import alignment

group_word_pieces = alignment._group_word_pieces

def group_cjk_bytes(pieces, language):
    if language not in ("ja", "zh"):
        return group_word_pieces(pieces, language)
    groups = []
    for is_byte, tokens in groupby(pieces, lambda token: bool(alignment.BYTE_FALLBACK_PIECE.fullmatch(token))):
        run = list(tokens)
        if not is_byte:
            groups.extend([piece] for piece in run)
            continue
        offset = 0
        for character in bytes(int(piece[3:5], 16) for piece in run).decode("utf-8"):
            end = offset + len(character.encode("utf-8"))
            groups.append(run[offset:end])
            offset = end
    return groups

alignment._group_word_pieces = group_cjk_bytes
`;

export const COHERE_MLX_RUNNER = `${COHERE_CJK_ALIGNMENT}
import json
import sys
from pathlib import Path
from mlx_audio.stt.generate import main

model, audio, language, output, expected = sys.argv[1:]
if sorted(path.name for path in Path(model).glob("*.safetensors")) != sorted(json.loads(expected)):
    raise ValueError("Unexpected Cohere weight files. Run: hyperframes models install cohere.")
sys.argv[1:] = ["--model", model, "--audio", audio, "--language", language, "--format", "json",
                "--output-path", output, "--gen-kwargs", '{"transcript_mode":"verbatim","word_timestamps":true}']
main()
`;

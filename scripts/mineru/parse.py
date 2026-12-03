"""Clew's pinned MinerU bridge. Writes structured output, never CLI/library state."""
import importlib.metadata
import os
from pathlib import Path
import re
import sys


MINIMUM_MINERU_VERSION = (4, 2, 3)


def _is_supported_version(raw: str, minimum: tuple[int, ...] = MINIMUM_MINERU_VERSION) -> bool:
    match = re.match(r"^\s*(?:(\d+)!)?(\d+(?:\.\d+)*)(.*)$", raw)
    if not match:
        return False
    epoch = int(match.group(1) or 0)
    release = tuple(int(part) for part in match.group(2).split("."))
    suffix = match.group(3).strip().lower()
    if suffix and not re.match(r"^(?:[-_.]?(?:a|b|c|rc|alpha|beta|pre|preview|dev|post)\d*)+(?:\+.*)?$|^\+.*$", suffix):
        return False
    is_prerelease = bool(re.match(r"^[-_.]?(?:a|b|c|rc|alpha|beta|pre|preview|dev)", suffix))
    width = max(len(release), len(minimum))
    padded_release = release + (0,) * (width - len(release))
    padded_minimum = minimum + (0,) * (width - len(minimum))
    if epoch > 0:
        return True
    if padded_release > padded_minimum:
        return True
    if padded_release < padded_minimum:
        return False
    return not is_prerelease


def main():
    if not _is_supported_version(importlib.metadata.version("mineru")):
        return 42
    from mineru.config import get_config
    from mineru.parser import MinerUParser
    from mineru.parser.writer import DataWriter

    config = get_config()
    # This provider is local. Never inherit a remote VLM/LLM endpoint from user config.
    config.model.vlm.server_url = ""
    config.llm_aided.features.title_leveling = False
    config.llm_aided.features.cross_page_table_cell_merge = False
    source, output = Path(sys.argv[1]), Path(sys.argv[2])
    requested_page_range = sys.argv[3].strip() if len(sys.argv) > 3 else ""
    page_range = requested_page_range if (source.suffix == ".pdf" and requested_page_range) else ("all" if source.suffix == ".pdf" else "")
    parser = MinerUParser(tier="standard", parse_mode="txt", image_analysis=False)
    try:
        result = parser.parse(source, page_range=page_range)
        export_root = (output.parent / "export").resolve()

        class SafeWriter(DataWriter):
            def write(self, path, data):
                # The SDK materializes assets; only safe relative paths enter this attachment.
                name = str(path)
                if not name or "\\" in name or ":" in name or any(part in ("", ".", "..") for part in name.split("/")):
                    raise ValueError("Unsafe MinerU export path")
                target = (export_root / name).resolve()
                if not target.is_relative_to(export_root) or target == export_root:
                    raise ValueError("MinerU export path escaped document")
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)

        result.save(SafeWriter())
        temporary = output.with_suffix(".tmp")
        temporary.write_bytes((export_root / "middle_json.json").read_bytes())
        os.replace(temporary, output)
    finally:
        parser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())

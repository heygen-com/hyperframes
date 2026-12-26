#!/usr/bin/env python3
"""Soft sound bed (pad + 4 soft cues) from the shared generator; writes assets/sfx.wav and out/audio_master.mp4."""
import pathlib, subprocess, sys
subprocess.run([sys.executable, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid" / "soft_sfx.py"), str(pathlib.Path(__file__).resolve().parents[1])], check=True)

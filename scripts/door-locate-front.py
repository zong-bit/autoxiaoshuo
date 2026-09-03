r"""检查 front_room.obj (原始全图生成) 是否有 TRELLIS 自建模的门洞."""
import runpy
import sys

src = open(r"W:\scripts\door-locate.py", encoding="utf-8").read()
src = src.replace(
    'for name in ["poly_outer_room", "poly_outer_room_matte", "inner_room_v2"]:',
    'for name in ["front_room"]:',
)
exec(compile(src, "door-locate.py", "exec"))

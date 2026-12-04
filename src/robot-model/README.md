# BellBot 3D model

An original concierge robot (about 1 m tall): a rounded base with a lidar puck and a glowing ring,
a slim neck, and a tilting tablet screen with a camera and depth-camera bar on top. The screen shows
a cartoon face whose ears glow while listening and whose mouth moves while speaking.

- `robot.py` builds the whole scene (robot plus a hotel lobby) and renders it:
  `blender -b -P robot.py` (options after `--`: `--no-render`, `--samples N`, `--scale PCT`,
  `--only render_listening.png,render_speaking.png`, `--no-anim`).
- `bellbot.blend` is the saved scene.
- Rig: the screen tilt is the custom property `Robot_Root["screen_tilt_deg"]` (positive looks up).
  Face states: `Robot_Root["face_state"]` (0 idle, 1 listening, 2 speaking) and
  `Robot_Root["mouth_open"]` (0 to 1). They work through drivers, no Python auto-run needed.
- Renders: `render_*.png`, and `speaking.mp4`, a 2-second talking close-up.
- Textures are CC0 from Poly Haven; see `textures/SOURCES.md`.

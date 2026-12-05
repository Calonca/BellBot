You are in the middle of a hackathon. Be as fast as possible. Make mistakes. Don't review code. Review just the outcome. Merge all PRs you want. You own the codebase. No tests.

Build and update guest-facing screens in `src/web-app`, the bundled iPad web view. Use the native bridge in `Sources/Concierge/Hybrid` for camera capture, camera preview, and TrueDepth face verification.

Keep document scanning on the iPad. Use PaddleOCR PP-OCRv5 (open source, Core ML models in `Models/TextRecognition`, read by `Sources/Concierge/PaddleTextReader.swift`) for OCR, the open models in `Sources/Concierge/OpenVision.swift` (YuNet faces, DocAligner card corners, YOLOX-Tiny people; Core ML files in `Models/OpenVision`) instead of Apple Vision, and the local Apertus model for document assessment. If the model is unavailable, direct the operator to install it and retry. Keep document images and extracted fields out of cloud AI requests.

Don't commit symlinks to machine-local folders (node_modules, models); worktrees may symlink them but they stay untracked.

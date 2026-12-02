// find-faces.swift — where the faces are in a picture, by Apple's Vision framework on this Mac (no model call, no
// cost, nothing leaves the machine). Used to keep on-screen graphics off a speaker's face (footage effects).
//   swift find-faces.swift a.jpg b.jpg …   →  JSON: [{ "file", "w", "h", "faces": [{ "x", "y", "w", "h" }] }]
// Boxes are fractions of the picture, measured from its TOP-LEFT corner.
import Foundation
import Vision
import AppKit

var out: [[String: Any]] = []
for path in CommandLine.arguments.dropFirst() {
  guard let img = NSImage(contentsOfFile: path), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    out.append(["file": path, "error": "could not be read"]); continue
  }
  let req = VNDetectFaceRectanglesRequest()
  let handler = VNImageRequestHandler(cgImage: cg, options: [:])
  do { try handler.perform([req]) } catch { out.append(["file": path, "error": "\(error)"]); continue }
  let faces = (req.results ?? []).map { f -> [String: Double] in
    let b = f.boundingBox   // normalised, origin bottom-left
    return ["x": Double(b.minX), "y": Double(1 - b.maxY), "w": Double(b.width), "h": Double(b.height)]
  }
  out.append(["file": path, "w": cg.width, "h": cg.height, "faces": faces])
}
let data = try JSONSerialization.data(withJSONObject: out, options: [])
print(String(data: data, encoding: .utf8)!)

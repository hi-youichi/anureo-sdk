workflow review(path: Path): ReviewFindings {
  step read = code readDocument(path: path)
  step review = agent reviewDocument

  read.document -> review.document

  return review.findings
}

workflow codeReview(path: Path): ReviewReport {
  step read = code readSource(path: path)
  step correctness = agent reviewCorrectness
  step reliability = agent reviewReliability
  step security = agent reviewSecurity
  step performance = agent reviewPerformance
  step compatibility = agent reviewCompatibility
  step maintainability = agent reviewMaintainability
  step summarize = code summarizeReview

  read.file -> correctness.file
  read.file -> reliability.file
  read.file -> security.file
  read.file -> performance.file
  read.file -> compatibility.file
  read.file -> maintainability.file

  read.file -> summarize.file
  correctness.findings -> summarize.correctness
  reliability.findings -> summarize.reliability
  security.findings -> summarize.security
  performance.findings -> summarize.performance
  compatibility.findings -> summarize.compatibility
  maintainability.findings -> summarize.maintainability

  return summarize.report
}

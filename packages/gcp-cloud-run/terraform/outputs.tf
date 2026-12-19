output "render_bucket_name" {
  description = "GCS bucket holding plan tarballs, chunk outputs, and final renders. Pass as renderToCloudRun({ bucketName })."
  value       = google_storage_bucket.render.name
}

output "project_name" {
  description = "Resource prefix used by this deployment."
  value       = var.project_name
}

output "render_service_name" {
  description = "Cloud Run service name."
  value       = google_cloud_run_v2_service.render.name
}

output "service_url" {
  description = "HTTPS URL of the Cloud Run render service, the audience of the workflow's ID token. Pass as renderToCloudRun({ serviceUrl })."
  value       = google_cloud_run_v2_service.render.uri
}

output "revision_url" {
  description = "Tag URL of the revision this apply deployed. Pass as renderToCloudRun({ revisionUrl }): every call of that render goes to this revision, whatever is deployed afterwards."
  value = one([
    for status in google_cloud_run_v2_service.render.traffic_statuses : status.uri
    if status.tag == "r${local.revision_id}"
  ])
}

output "revision_id" {
  description = "Id of the revision this apply deployed."
  value       = local.revision_id
}

output "tagged_revision_ids" {
  description = "Ids of the revisions that keep a tag URL, newest first. `hyperframes cloudrun deploy` passes the first ones back as retained_revisions."
  value       = local.tagged_revision_ids
}

output "workflow_name" {
  description = "Workflow id. Pass as renderToCloudRun({ workflowId })."
  value       = google_workflows_workflow.render.name
}

output "workflow_id_full" {
  description = "Fully-qualified workflow resource name."
  value       = google_workflows_workflow.render.id
}

output "run_service_account_email" {
  description = "Render service identity (read/write the render bucket)."
  value       = google_service_account.run_sa.email
}

output "workflow_service_account_email" {
  description = "Workflow identity (invokes the render service)."
  value       = google_service_account.workflow_sa.email
}

output "region" {
  description = "Region everything was deployed into. Pass as renderToCloudRun({ location })."
  value       = var.region
}

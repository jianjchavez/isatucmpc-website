// Send the applicant photo to the coop with the application, so MemberFolio can save it as the member photo.
// Off: the photo stays on the applicant's device and only fills the printed form.
// Keep false until the DPO approves the privacy wording; turn on together with
// APPLICATION_PHOTO_UPLOAD = "on" in worker/wrangler.toml.
export const APPLICATION_PHOTO_UPLOAD: boolean = false;

// The coop's copy of the applicant's 2-page download (application form + Subscription
// Agreement), filled by the same code the browser uses (src/lib/pdf-fill.ts) and attached
// to the coop's notification email. The photo is not drawn here, so the 2 × 2 box stays
// empty; the applicant's signed printout carries it (and, only while APPLICATION_PHOTO_UPLOAD
// is on, the stored record carries it for MemberFolio).
import { fillApplicationPdf } from '../../../src/lib/pdf-fill';
import { EMPLOYMENT_STATUSES } from '../../../src/lib/membership-record';
import { ageOn } from '../../../src/lib/subscription';
import regular from '../../../public/forms/Regular_Application_Form.pdf';
import associate from '../../../public/forms/Associate_Application_Form.pdf';
import subscription from '../../../public/forms/Subscription_Agreement.pdf';
import type { WebsiteApplicationRecordInput } from './record';

const TEMPLATES: Record<string, ArrayBuffer> = {
  'Regular_Application_Form.pdf': regular,
  'Associate_Application_Form.pdf': associate,
  'Subscription_Agreement.pdf': subscription,
};

/** `today` is the Manila date of submission, YYYY-MM-DD. Null when the record has no membership type. */
export async function buildApplicationPdf(r: WebsiteApplicationRecordInput, applicationNo: string, today: string): Promise<Uint8Array | null> {
  if (r.membershipType !== 'Regular' && r.membershipType !== 'Associate') return null;
  return fillApplicationPdf(r.membershipType, {
    applicationNo,
    firstName: r.firstName, middleName: r.middleName, lastName: r.lastName, extension: r.extension,
    dob: r.dateOfBirth, placeOfBirth: r.placeOfBirth, email: r.email, contactNumber: r.contactNumber,
    gender: r.gender, civilStatus: r.civilStatus,
    presentHomeAddress: r.presentAddress, homeAddress: r.permanentAddress,
    tinNumber: r.tinNumber, validIdNumber: r.validIdNumber,
    employmentCategory: r.employmentCategory,
    statusOfEmployment: EMPLOYMENT_STATUSES.find(s => s.value === r.statusOfEmployment)?.label ?? r.statusOfEmployment,
    profession: r.profession,
    emergencyName: r.emergencyContact.name, emergencyContact: r.emergencyContact.phone,
    emergencyRelationship: r.emergencyContact.relationship,
    isatuEmployee: r.isatuEmployee, campus: r.campus,
    associateQualification: r.associateQualification, associateOrgSpecify: r.associateSpecify,
    recommenderName: r.recommender.name, recommenderRelationship: r.recommender.relationship,
    recommenderCampus: r.recommender.campus,
    spouseName: r.spouse.name, spouseDob: r.spouse.dateOfBirth, spouseContact: r.spouse.contact,
    parentName: r.parent.name, parentDob: r.parent.dateOfBirth, parentContact: r.parent.contact,
    beneficiaries: r.beneficiaries.map(b => ({
      name: b.fullName, dob: b.dateOfBirth, relationship: b.relationship,
      age: b.dateOfBirth ? String(ageOn(b.dateOfBirth, today)) : '',
    })),
    sharesSubscribed: r.shares, yearsToPay: r.years,
    dateAccomplished: today,
  }, async file => new Uint8Array(TEMPLATES[file]));
}

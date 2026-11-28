// A stand-in for Book 5: one sheet per therapy line, the columns that file is
// described as having, and the overlaps that matter (a provider on both the
// asthma and pulmonology sheets; a TPN-only practice with no IG at all).
const XLSX = require('xlsx');

const H = ['NPI','Provider Name','Street Address','City','State','Postal Code','Telephone',
           'Primary Specialty','Secondary Specialty','Primary Office Location',
           'Claims','Patients','Highest Affiliated Organization','Percent Sent'];
const row = (npi,name,addr,city,zip,spec,sub,office,claims,pts,org,pct) =>
  ({ 'NPI':npi,'Provider Name':name,'Street Address':addr,'City':city,'State':'OH',
     'Postal Code':zip,'Telephone':'5135551212','Primary Specialty':spec,
     'Secondary Specialty':sub,'Primary Office Location':office,'Claims':claims,
     'Patients':pts,'Highest Affiliated Organization':org,'Percent Sent':pct });

const ig = [
  row('1111111111','Singh, Ishpreet','100 Main St','Cincinnati','45219','Allergy & Immunology','', 'Sample City Allergy',null,null,'RIVAL ALPHA',70),
  row('2222222222','Patel, Nita','100 Main St','Cincinnati','45219','Neurology','Neuromuscular','Sample City Allergy',null,null,'RIVAL BRAVO HEALTH',100),
];
// a GI group that infuses in house — no IG prescribers at all
const anti = [
  row('3333333333','Gupta, Ravi','55 Clyo Rd','Dayton','45458','Gastroenterology','','Sample Digestive Specialists',412,37,'RIVAL ALPHA',60),
  row('4444444444','Olsen, Mark','55 Clyo Rd','Dayton','45458','Rheumatology','','Sample Digestive Specialists',260,21,'EXAMPLE HOSPITAL',100),
];
const tpn = [
  row('5555555555','Brown, Alice','900 Burnet Ave','Cincinnati','45229','Pediatrics','Critical Care','Childrens Nutrition',880,64,'ACME FIELD SERVICES OF ASHEVILLE',50),
  // an emergency doctor with volume: specialty says no, the claims say yes
  row('6666666666','Diaz, Hector','900 Burnet Ave','Cincinnati','45229','Emergency Medicine','','Childrens Nutrition',150,12,'AMERIMED',80),
];
const asthma = [
  row('7777777777','Nguyen, Linh','400 Smith Rd','Cincinnati','45226','Allergy & Immunology','','Sample East Allergy',320,28,'RIVAL OSCAR INFUSIONS',90),
  row('8888888888','Reed, Carol','400 Smith Rd','Cincinnati','45226','Pulmonary Disease','','Sample East Allergy',180,15,'RIVAL OSCAR INFUSIONS',100),
];
// no claims column at all, and 1 of its 2 providers is already on asthma
const pulm = [
  { ...row('8888888888','Reed, Carol','400 Smith Rd','Cincinnati','45226','Pulmonary Disease','','Sample East Allergy',null,null,'RIVAL OSCAR INFUSIONS',100), Claims: undefined, Patients: undefined },
  { ...row('9999999999','Hall, Jim','400 Smith Rd','Cincinnati','45226','Pulmonary Disease','Sleep Medicine','Sample East Allergy',null,null,null,null), Claims: undefined, Patients: undefined },
];

const wb = XLSX.utils.book_new();
const add = (name, rows) => XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows, { header: H }), name);
XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Read me'],['Built from 2025 claims']]), 'Read me');
add('IG', ig); add('Anti-Inflammatory', anti); add('TPN', tpn); add('Asthma', asthma); add('Pulmonology', pulm);
module.exports = { write: (p) => { XLSX.writeFile(wb, p); return p; } };

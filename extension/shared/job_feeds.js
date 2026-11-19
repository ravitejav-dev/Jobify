// Staffing directory, networking links and the extension entry points for live jobs.
import { getJobFeed, getRankedJobs } from "./jobs/store.js";

// Multi-Platform Job Aggregator & Personalized Recommendation Engine
// Pulls live roles across Workday, LinkedIn, Dice, Greenhouse, Ashby, Lever, SmartRecruiters, Microsoft, Indeed, BuiltIn + 128 Staffing Agencies
import { evaluateJobMatch } from "./ats_analyzer.js";

export const STAFFING_AGENCIES_SHEET_URL = "https://docs.google.com/spreadsheets/d/104UdCGR4sS9GGAH7jUvOzND2fnVgNa_SeEfz5G3BqYc/edit";

export const STAFFING_AGENCIES_DIRECTORY = [
  {
    "name": "Rose International, Inc.",
    "url": "https://www.roseit.com/hotjobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Pyramid Consulting, Inc",
    "url": "https://www.pyramidci.com/career",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Ettain Group",
    "url": "https://jobs.ettaingroup.com/job-board",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Beacon Hill Staffing Group",
    "url": "https://www.beaconhillstaffing.com/Job-Seekers/Find-a-Job",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "STB Technology Solutions Inc",
    "url": "https://stbtechnologysolutions.com/careers",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Kelly Services",
    "url": "https://www.kellyservices.us/us/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Eliassen Group",
    "url": "https://careers.eliassen.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Collabera Inc.",
    "url": "https://www.collabera.com/find-a-job/search-jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "MATRIX",
    "url": "https://opportunities.matrixres.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Brillio",
    "url": "https://www.brillio.com/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Red Oak Technologies, Inc",
    "url": "http://www.redoaktech.com/Site/Careers",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Prodapt",
    "url": "http://www.prodapt.com/en/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Pinnacle1",
    "url": "https://www.pinnacle1.com/jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "United Software Group, Inc.",
    "url": "https://www.usgrpinc.com/open-jobs.php",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Randstad Technologies, LLC",
    "url": "https://www.randstadusa.com/jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Robert Half Technology",
    "url": "https://www.roberthalf.com/jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Centizen Inc",
    "url": "https://www.centizen.com/ats/careers/index.php?m=careers&p=showAll",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Apetan Consulting LLC",
    "url": "https://www.apetan.com/careers/apply-now/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Proliance Consulting",
    "url": "https://www.prolianceconsult.com/for-candidates/current-openings/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Diverse Lynx, LLC",
    "url": "https://www2.jobdiva.com/portal/?a=9xjdnw687b7a7nvvdyut936kpjlgy0023blrozaecads0pdnwppcswnaaku8ji2g&compid=0#/",
    "portalType": "JobDiva",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Apex Systems",
    "url": "https://itcareers.apexsystems.com/en-US/search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Systems Personnel, Inc",
    "url": "http://systemspersonnel.com/search-jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Asset Employment Group",
    "url": "https://www.assetemploymentgroup.com/jobs/#/jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "E-bit Consulting",
    "url": "http://www.e-bitconsulting.com/open-positions/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Judge Group",
    "url": "https://www.judge.com/jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Insight Global LLC",
    "url": "https://jobs.insightglobal.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "MODIS",
    "url": "https://www.modis.com/en-us/job-seekers/search-jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "The Select Group",
    "url": "https://www.selectgroup.com/career-seekers/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "GetinFocus",
    "url": "https://www.getinfocus.com/jobboard/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Aerotek",
    "url": "https://www.aerotek.com/jobs/en-US/search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Experis",
    "url": "https://www.experisjobs.us/experisjobs/job-search.htm?",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Boston Technology",
    "url": "https://www.boston-technology.com/career-openings/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Thomsonreuters",
    "url": "http://jobs.thomsonreuters.com/ListJobs/All",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Signature Consultants",
    "url": "https://jobs.sigconsult.com/search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Strategic Staffing Solutions",
    "url": "https://careers.strategicstaff.com/#/jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "ATR International",
    "url": "https://www.atrinternational.com/careernetwork/search_for_results.php",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "CRG",
    "url": "https://www.jobs.net/jobs/crg/en-us/search/",
    "portalType": "Jobs.net",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Yoh Staffing Services",
    "url": "https://jobs.yoh.com/#/jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Vaco",
    "url": "https://jobs.vaco.com/en-US/search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Trident Consulting",
    "url": "https://www2.jobdiva.com/portal/?a=rbjdnwnpqu5fgbst6dmpaul6tih49e0395m8noheejmskq9k7y1tqyci3xn28rm9&compid=0#/",
    "portalType": "JobDiva",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "piper companies",
    "url": "https://careers.pipercompanies.com/job-search/#[%22Piper%20Companies%22]|||||1",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Intraedge",
    "url": "https://jobs.intraedge.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "manifesttechnology",
    "url": "https://manifesttechnology.net/solutions/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Contemporary Staffing Solutions",
    "url": "https://www.contemporarystaffing.com/job-seekers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "KellyMitchell Group, Inc",
    "url": "https://kellymitchell.com/find-a-job/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "bcforward",
    "url": "https://bcforward.jobs.net/en-US/search",
    "portalType": "Jobs.net",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "The Armada Group",
    "url": "https://jobs.thearmadagroup.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Axius Technologies Inc",
    "url": "https://www.axiustek.com/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Software Guidance & Assistance, Inc",
    "url": "https://www.sgainc.com/jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "HORIZONTAL INTEGRATION",
    "url": "https://www.horizontaltalent.com/job-board",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Venturi Group",
    "url": "https://www.venturi-group.com/us/job/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Tier4Group",
    "url": "https://tier4group.com/jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "The Execu-search",
    "url": "https://careers.execu-search.com/jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Techlink Systems",
    "url": "https://www.techlinksystems.com/search-jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Adeccousa",
    "url": "https://www.adeccousa.com/jobs/job-search/cat-engineering/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Systems Intergation Solutions",
    "url": "http://search2.smartsearchonline.com/sis/jobs/process_jobsearch.asp#all-jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "GetHired",
    "url": "https://www.gettinghired.com/en/jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Allegispartners",
    "url": "https://careers-allegispartners.icims.com/jobs/search?ss=1",
    "portalType": "iCIMS",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Atrilogy",
    "url": "https://atrilogy.catsone.com/careers/",
    "portalType": "CATS",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Turnberry Solutions",
    "url": "https://turnberrysolutions.com/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Axle Informatics",
    "url": "https://jobs-axleinfo.icims.com/jobs/search?hashed=-435737596&mobile=false&width=1100&height=500&bga=true&needsRedirect=false&jan1offset=-300&jun1offset=-240",
    "portalType": "iCIMS",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Diversant",
    "url": "https://www.diversant.com/job-search/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Thomson Technologies",
    "url": "https://jobs.thompsontechnologies.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Tekpartners",
    "url": "https://www.tekpartners.com/jobs/all/all/all/all/all/all/?all_jobs=true",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Teksystems",
    "url": "https://www.teksystems.com/en/it-jobs/search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "RootShell",
    "url": "https://www.rootshellinc.com/index.php?option=com_content&view=article&id=83&Itemid=617",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Mondo",
    "url": "https://www.mondo.com/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Kforce staffing",
    "url": "https://www.kforce.com/find-work/search-jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Cprime",
    "url": "https://www.cprime.com/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Synechron",
    "url": "https://www.synechron.com/careers",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "JeffersonFrank",
    "url": "https://www.jeffersonfrank.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "FRGconsulting",
    "url": "https://www.frgconsulting.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Nigelfrank",
    "url": "https://www.nigelfrank.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Compugain",
    "url": "https://www.compugain.com/careers-2/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Motionrecruitment",
    "url": "https://motionrecruitment.com/tech-jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Eliassen Group",
    "url": "https://careers.eliassen.com/en-US/search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "The Job Network",
    "url": "https://jobs.thejobnetwork.com/Jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Foot Bridge",
    "url": "https://footbridgecompany.com/job-search/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Ametx",
    "url": "https://us.amtexsystems.com/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Eclaroit",
    "url": "https://careers.eclaroit.com/jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Harvey Nash",
    "url": "https://careers.harveynashusa.com/jobsearch/#|||1",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Primus",
    "url": "https://primusglobal.com/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Experis ManpowerGroup",
    "url": "https://www.experisjobs.us/exp_us/en/job-categories/information-technology-jobs.htm",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Volt Expert Momentum",
    "url": "https://jobs.volt.com/search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Artech",
    "url": "https://www1.jobdiva.com/private/myjobs/searchjobsdone_outside.jsp?a=fae2c5e9bca42a9479e00ce1ced2108b579524f6def953ff39176c0656562726d9",
    "portalType": "JobDiva",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "XT Global",
    "url": "http://careers.xtglobal.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Soft World",
    "url": "https://jobs.softworldinc.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "SDHR Consulting",
    "url": "https://www.theapplicantmanager.com/careers?co=sd",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "a2c",
    "url": "https://twitter.com/A2CJobs?ref_src=twsrc%5Etfw%7Ctwcamp%5Eembeddedtimeline%7Ctwterm%5Eprofile%3AA2CJobs&ref_url=http%3A%2F%2Fwww.a2c.com%2FCAREERS.aspx",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Trigyn Technologies",
    "url": "https://www.trigyn.com/careers?f%5B0%5D=regions_job_opening%3ANorth%20America&no_cache=piXlYIkv",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Info Sec",
    "url": "https://isc.sans.edu/jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Envision",
    "url": "https://recruiting.ultipro.com/LEA1007LPAQ/JobBoard/ba394e2a-343c-42ba-9d2a-33d78b79790c/",
    "portalType": "UltiPro",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "S.com",
    "url": "https://www.scom-usa.com/jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Open Systems Technologies",
    "url": "https://www.opensystemstech.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Starpoint",
    "url": "https://www.starpointco.com/wp-login.php",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Maxonic",
    "url": "https://www.maxonic.com/openings.php",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "The CSI Companies",
    "url": "https://thecsicompanies.com/job-portal/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Aetech Information Technologies",
    "url": "https://aetea.com/consultants/job-search/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "CB Insight",
    "url": "https://app.cbinsights.com/login",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Make the difference",
    "url": "https://jobs.makecor.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Rose International Careers",
    "url": "https://www.zippia.com/rose-international-careers-37031/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Smith Hanley",
    "url": "https://jobs.smithhanley.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Murphy USA",
    "url": "https://jobs.murphyusa.com/jobsearch/#All~Job~Categories|All~Job~Locations||d-ASC|1",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Advantage Resourcing",
    "url": "https://www.advantageresourcing.com/clients/it",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Patel",
    "url": "https://www.patelcorp.com/job-openings/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Qaanalysts",
    "url": "https://www.qanalysts.com/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "SGA inc",
    "url": "http://www.sgainc.com/jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Disys",
    "url": "https://careers.disys.com/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Ascent",
    "url": "https://ascentsg.com/search/job/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "ACRO Service corporation",
    "url": "https://www.acrocorp.com/index.php/search-jobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "ATR Internationl",
    "url": "https://www.atrinternational.com/jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "AVID",
    "url": "https://www.avidtr.com/it-job-search.aspx",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Andimo",
    "url": "https://www.andiamogo.com/job/search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Atlantic Resource Group",
    "url": "https://www.atlanticresource.com/jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Tech Fetch",
    "url": "https://www.techfetch.com/job-openings/enduretechinc.com",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Epitec",
    "url": "https://epitec.com/search-jobs/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "CRS",
    "url": "https://jobs.crshireright.com/index.smpl",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Trace3",
    "url": "https://www.trace3.com/careers",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Oxford Solutions",
    "url": "https://jobs.oxfordsolutionsinc.com/index.smpl?arg=jb_search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "GTT",
    "url": "https://www1.jobdiva.com/portal/?a=5cjdnwenzpqejkgxijtvgahld0va90009c0e3c8jutidwbg0unjxodtsm81az828&compid=0#/",
    "portalType": "JobDiva",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "CCS Global Tech",
    "url": "https://www.ccsglobaltech.com/careers/",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "EClaro",
    "url": "https://www2.jobdiva.com/private/myjobs/searchjobsdone_outside.jsp?SearchString=&positiontype=2&country=&zipcode=&miles=0&a=5d5f69v527403e22585f1645edcad6bc384f9497b620b9c7ef243dfeb849ea9b?&divisions=&divisions2=&jobtypes=2,4,",
    "portalType": "JobDiva",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "OnPoint Solutions",
    "url": "https://pfs.aviontego.com/portals/Portals/JobBoard/JobSearch.aspx?CompanyID=PFS",
    "portalType": "Avionte",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "SimplyOPT",
    "url": "https://www.simplyopt.com/search-job.html",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Open Systems Tech",
    "url": "https://www.opensystemstech.com/jobs-search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Flex Jobs",
    "url": "https://www.flexjobs.com/search",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Jsfirm",
    "url": "https://www.jsfirm.com/searchjobs",
    "portalType": "Direct Staffing Portal",
    "h1bSponsor": true,
    "supportsW2C2C": true
  },
  {
    "name": "Brooksource",
    "url": "https://app.employstream.com/jobs/brooksource/search",
    "portalType": "EmployStream",
    "h1bSponsor": true,
    "supportsW2C2C": true
  }
];

export { getJobFeed };

export async function fetchPersonalizedRecommendations(profile, filters = {}, evidenceBank = null) {
  const { jobs } = await getRankedJobs(profile, filters, evidenceBank);
  return jobs;
}

export function buildNetworkCopilotPathways(company, role = "AI Engineer") {
  const compClean = (company || "Company").trim();
  const encComp = encodeURIComponent(`"${compClean}"`);
  const encRole = encodeURIComponent(role);

  return [
    {
      label: `Clark University Alumni at ${compClean}`,
      badge: "Warmest Alumni Path",
      description: "Find fellow Clark University M.S./CS grads working at this company.",
      url: `https://www.linkedin.com/search/results/people/?keywords=${encComp}%20%22Clark%20University%22`
    },
    {
      label: `Ex-GlobalLogic / Google AI Peers at ${compClean}`,
      badge: "Shared Work Overlap",
      description: "Engineers with shared Google / GlobalLogic background now at target company.",
      url: `https://www.linkedin.com/search/results/people/?keywords=${encComp}%20(%22GlobalLogic%22%20OR%20%22Google%22)%20AI`
    },
    {
      label: `AI / Platform Engineering Managers at ${compClean}`,
      badge: "Hiring Manager Direct",
      description: "Engineering Managers & Leads on AI, LLM, and Platform teams.",
      url: `https://www.linkedin.com/search/results/people/?keywords=${encComp}%20%22Engineering%20Manager%22%20(AI%20OR%20Platform%20OR%20Machine%20Learning)`
    },
    {
      label: `Technical Recruiters at ${compClean}`,
      badge: "Recruiter Fast-Track",
      description: "Technical & AI/ML Recruiters hiring for engineering roles.",
      url: `https://www.linkedin.com/search/results/people/?keywords=${encComp}%20%22Technical%20Recruiter%22`
    },
    {
      label: `Team Engineers (${role})`,
      badge: "Peer Referral",
      description: "Individual contributors in similar roles who receive referral bonuses.",
      url: `https://www.linkedin.com/search/results/people/?keywords=${encComp}%20${encRole}`
    }
  ];
}

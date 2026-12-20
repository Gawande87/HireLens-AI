const PDFDocument = require('pdfkit');

/**
 * PDF Service for HireLens AI
 * Dynamically generates vector PDF offer letters using pdfkit with zero external cloud dependencies.
 *
 * @param {object} params
 * @param {string} params.candidateName
 * @param {string} params.jobTitle
 * @param {string} [params.department='Engineering']
 * @param {string} [params.salary='$145,000 / year']
 * @param {string} [params.equity='0.15% Options']
 * @param {string} [params.startDate]
 * @param {string} [params.companyName='HireLens AI Technologies']
 * @param {string} [params.recruiterName='Hiring Team']
 * @returns {Promise<Buffer>}
 */
function generateOfferLetterPDF({
  candidateName = 'Valued Candidate',
  jobTitle = 'Software Engineer',
  department = 'Engineering',
  salary = '$145,000 / year',
  equity = '0.15% Options',
  startDate = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
  companyName = 'HireLens AI Technologies Inc.',
  recruiterName = 'Talent Acquisition Team',
}) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        margin: 50,
        size: 'A4',
        info: {
          Title: `Employment Offer - ${candidateName}`,
          Author: companyName,
          Subject: `Offer of Employment for ${jobTitle}`,
        },
      });

      const buffers = [];
      doc.on('data', (chunk) => buffers.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(buffers)));
      doc.on('error', (err) => reject(err));

      // Header Banner
      doc.rect(50, 50, 495, 60).fill('#0f172a');
      doc.fillColor('#ffffff')
        .fontSize(20)
        .font('Helvetica-Bold')
        .text('HIRELENS AI', 70, 68)
        .fontSize(10)
        .font('Helvetica')
        .text('OFFICIAL OFFER OF EMPLOYMENT', 70, 92);

      doc.fillColor('#1e293b').moveDown(4);

      // Date & Recipient
      const today = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
      doc.fontSize(10).font('Helvetica-Bold').text(`Date: ${today}`);
      doc.text(`Candidate: ${candidateName}`).moveDown(1);

      // Greeting
      doc.font('Helvetica-Bold').fontSize(14).text(`Dear ${candidateName},`);
      doc.moveDown(0.5);

      doc.font('Helvetica').fontSize(10).lineGap(4).text(
        `On behalf of ${companyName}, we are thrilled to extend this formal offer of employment for the position of ` +
        `${jobTitle} within our ${department} department. Following your comprehensive technical assessment and interview evaluation, ` +
        `our team was deeply impressed by your engineering problem-solving, architectural reasoning, and professional communication.`
      );
      doc.moveDown(1);

      // Summary Table Box
      doc.rect(50, doc.y, 495, 120).fillAndStroke('#f8fafc', '#cbd5e1');
      const boxY = doc.y + 12;

      doc.fillColor('#0f172a')
        .fontSize(11)
        .font('Helvetica-Bold')
        .text('POSITION & COMPENSATION SUMMARY', 70, boxY);

      doc.fontSize(10).font('Helvetica');
      doc.text(`Role Title:`, 70, boxY + 22).font('Helvetica-Bold').text(jobTitle, 180, boxY + 22);
      doc.font('Helvetica').text(`Department:`, 70, boxY + 38).font('Helvetica-Bold').text(department, 180, boxY + 38);
      doc.font('Helvetica').text(`Base Salary:`, 70, boxY + 54).font('Helvetica-Bold').text(salary, 180, boxY + 54);
      doc.font('Helvetica').text(`Equity Grant:`, 70, boxY + 70).font('Helvetica-Bold').text(equity, 180, boxY + 70);
      doc.font('Helvetica').text(`Anticipated Start:`, 70, boxY + 86).font('Helvetica-Bold').text(startDate, 180, boxY + 86);

      doc.y = boxY + 125;
      doc.moveDown(1);

      // Terms
      doc.fillColor('#1e293b').font('Helvetica-Bold').fontSize(11).text('TERMS OF EMPLOYMENT & ONBOARDING');
      doc.font('Helvetica').fontSize(9).lineGap(3).text(
        `This offer is contingent upon standard background verification. Your comprehensive compensation includes standard ` +
        `medical, dental, and vision coverage, flexible PTO, and home office stipend. To accept this offer, please sign and date ` +
        `below and return this letter through your HireLens candidate portal within seven (7) business days.`
      );
      doc.moveDown(2);

      // Signature Block
      const sigY = doc.y;
      doc.strokeColor('#94a3b8').lineWidth(1);

      // Company line
      doc.moveTo(70, sigY + 40).lineTo(250, sigY + 40).stroke();
      doc.fontSize(9).font('Helvetica-Bold').text(recruiterName, 70, sigY + 45);
      doc.font('Helvetica').fontSize(8).text(`For ${companyName}`, 70, sigY + 57);

      // Candidate line
      doc.moveTo(315, sigY + 40).lineTo(495, sigY + 40).stroke();
      doc.fontSize(9).font('Helvetica-Bold').text(candidateName, 315, sigY + 45);
      doc.font('Helvetica').fontSize(8).text('Candidate Acceptance Signature & Date', 315, sigY + 57);

      // Footer
      doc.fontSize(8).fillColor('#64748b').text(
        'Generated automatically by HireLens AI Recruitment Platform · Verified Digital Audit Record',
        50,
        770,
        { align: 'center', width: 495 }
      );

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  generateOfferLetterPDF,
};

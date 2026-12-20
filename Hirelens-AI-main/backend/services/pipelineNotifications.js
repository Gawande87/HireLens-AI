'use strict';

const Notification = require('../models/Notification');
const Job = require('../models/Job');
const User = require('../models/User');
const JobApplication = require('../models/JobApplication');
const { sendMail } = require('./Mailer');

async function notifyRecruiters({ candidateId, jobId, type, title, message }) {
  const jobIds = jobId
    ? [jobId]
    : (await JobApplication.find({ candidateId }).distinct('jobId'));
  const jobs = await Job.find({ _id: { $in: jobIds } }).select('_id recruiterId title').lean();
  for (const job of jobs) {
    await Notification.create({
      recipientId: job.recruiterId,
      type,
      candidateId,
      jobId: job._id,
      title,
      message,
    });
    const recruiter = await User.findById(job.recruiterId).select('email').lean();
    await sendMail({
      to: recruiter?.email,
      subject: title,
      text: `${message}\n\nJob: ${job.title}`,
    });
  }
}

async function notifyResumeParsed(profile) {
  const candidate = await User.findById(profile.candidateId).select('name').lean();
  await notifyRecruiters({
    candidateId: profile.candidateId,
    type: 'resume_parsed',
    title: 'Candidate resume parsed',
    message: `${candidate?.name || 'A candidate'}'s resume parsing has finished.`,
  });
}

async function notifyResumeForwarded({ candidateId, jobId }) {
  const candidate = await User.findById(candidateId).select('name').lean();
  await notifyRecruiters({
    candidateId,
    jobId,
    type: 'resume_forwarded',
    title: 'Candidate resume received',
    message: `${candidate?.name || 'A candidate'}'s parsed resume has been forwarded for this job.`,
  });
}

async function notifyScoreReady({ candidateId, jobId, score }) {
  await notifyRecruiters({
    candidateId,
    jobId,
    type: 'score_ready',
    title: 'Candidate auto-score ready',
    message: `The automated application score is ready (${score}/100).`,
  });
}

module.exports = { notifyResumeParsed, notifyResumeForwarded, notifyScoreReady };

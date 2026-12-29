import { Api } from 'teleproto';
import { snapshotEntities, type Fields } from './codec';

export function snapshotPoll(poll: Api.Poll, results: Api.PollResults): Fields {
  const votes = new Map(results.results?.map(vote => [vote.option.toString('base64'), vote]));
  let chosen: number | null = null, correct: number | null = null;
  const options = poll.answers.flatMap((answer, index) => {
    if (!(answer instanceof Api.PollAnswer)) return [];
    const data = answer.option.toString('base64'), vote = votes.get(data);
    if (vote?.chosen) chosen = index;
    if (vote?.correct) correct = index;
    return [{_type: 'PollOption', text: answer.text.text, voter_count: vote?.voters ?? 0, data: {_type: 'Bytes', data}}];
  });
  return {_type: 'Poll', type: 'poll', poll_type: poll.quiz ? 'quiz' : 'regular', id: poll.id.toString(),
    question: poll.question.text, question_entities: snapshotEntities(poll.question.text, poll.question.entities), options,
    total_voter_count: results.totalVoters ?? null, is_closed: Boolean(poll.closed), is_anonymous: !poll.publicVoters,
    allows_multiple_answers: Boolean(poll.multipleChoice), chosen_option_id: chosen, correct_option_id: correct,
    explanation: results.solution ?? null, explanation_entities: snapshotEntities(results.solution ?? '', results.solutionEntities),
    open_period: poll.closePeriod ?? null, close_date: poll.closeDate ?? null};
}

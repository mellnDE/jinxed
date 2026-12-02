// Deliberate violation fixture: contracts must stay infrastructure-free.
import { connect } from 'nats';
export const impure = connect;

import {
  acceptInvite, getUser, handleAuthCallback, login, logout, requestPasswordRecovery, signup, updateUser,
} from '@netlify/identity';

window.aveIdentity = Object.freeze({
  acceptInvite, getUser, handleAuthCallback, login, logout, requestPasswordRecovery, signup, updateUser,
});

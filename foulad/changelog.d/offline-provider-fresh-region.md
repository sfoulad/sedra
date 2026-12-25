checkout: offline payments work on a freshly provisioned region

- A region created at provisioning now includes `pp_offline_sedra`. Before, only the one-time migration added it, so a fresh deployment offered offline methods that checkout refused.

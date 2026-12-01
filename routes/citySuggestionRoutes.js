const express = require('express');
const router = express.Router();
const cityController = require('../controllers/citySuggestionController');

router.get('/suggestions', cityController.getCitySuggestions);
router.get('/states', cityController.getStateSuggestions);
router.get('/pincode/:pincode', cityController.getPincodeLocation);

module.exports = router;